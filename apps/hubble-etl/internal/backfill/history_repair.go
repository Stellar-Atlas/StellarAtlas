package backfill

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/stellar/go-stellar-sdk/network"
	"github.com/stellar/stellar-etl/v2/stellaratlas-hubble/internal/catalog"
	"github.com/stellar/stellar-etl/v2/stellaratlas-hubble/internal/clickhouse"
	"github.com/stellar/stellar-etl/v2/stellaratlas-hubble/internal/ingestion"
)

// Pin an exact attempt, not a persistent instruction to retry this UUID.
var repairPattern = regexp.MustCompile(`^(check|apply):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(failed|started):([1-9][0-9]{15}):([0-9a-f]{64})$`)

type repairRequest struct {
	prefix                        bool
	mode, batchID, status, digest string
	updatedMicros                 int64
}

func parseRepair(raw string) (repairRequest, error) {
	raw, prefix := strings.CutPrefix(raw, "prefix-")
	m := repairPattern.FindStringSubmatch(raw)
	if m == nil {
		return repairRequest{}, fmt.Errorf("expected check|apply:batch_uuid:failed|started:updated_microseconds:source_sha256")
	}
	us, err := strconv.ParseInt(m[4], 10, 64)
	return repairRequest{prefix: prefix, mode: m[1], batchID: m[2], status: m[3], updatedMicros: us, digest: m[5]}, err
}

// Only worker #1 owns this set. One metadata query per pass; a partial
// batch is not rescanned on every poll. The persistent started/failed marker
// independently fences every repair that progressed past preflight.
func historyRepairPass(cfg Config) func(context.Context, context.Context, *currentClaims) error {
	seen := make(map[string]bool)
	after := ""
	return func(ctx, admissionCtx context.Context, claims *currentClaims) error {
		if cfg.HistoryRepair != "auto" {
			req, err := parseRepair(cfg.HistoryRepair)
			if err != nil {
				return err
			}
			return repairHistory(ctx, admissionCtx, cfg, claims, req)
		}
		if cfg.HistoryStoragePolicy == nil {
			return fmt.Errorf("automatic history repair needs paired capacity")
		}
		// Capacity deferral is not a repair attempt. Reconsider the oldest
		// candidate at the next interval without burning its inspection.
		probe, cancel := context.WithTimeout(admissionCtx, 35*time.Second)
		defer cancel()
		if err := cfg.Client.CheckHistoricalBulkReserve(probe, *cfg.HistoryStoragePolicy, cfg.WorkerCount-1); err != nil {
			return err
		}
		rows, err := cfg.Client.RepairCandidates(probe, after)
		if err != nil {
			return err
		}
		req, next, err := nextRepair(rows, seen)
		if err != nil {
			return err
		}
		after = next
		if req.batchID == "" {
			return nil
		}
		if err := repairHistory(ctx, admissionCtx, cfg, claims, req); err != nil {
			if errors.Is(err, clickhouse.ErrRepairNonEmpty) {
				seen[req.batchID] = true
			}
			return fmt.Errorf("automatic repair batch=%s: %w", req.batchID, err)
		}
		return nil
	}
}

// The cursor only advances selection. Wrap back to the beginning at EOF so
// transient refusals and candidates appearing behind the cursor aren't lost.
func nextRepair(rows []string, seen map[string]bool) (repairRequest, string, error) {
	var selected repairRequest
	var after string
	for _, row := range rows {
		start, pin, ok := strings.Cut(row, ":")
		ledger, err := strconv.ParseUint(start, 10, 32)
		if !ok || err != nil || ledger < 2 {
			return repairRequest{}, "", fmt.Errorf("invalid historical attempt start")
		}
		req, err := parseRepair("apply:" + pin)
		if err != nil {
			return repairRequest{}, "", err
		}
		if selected.batchID == "" && !seen[req.batchID] {
			selected, after = req, row
		}
	}
	if selected.batchID == "" && len(rows) == 256 {
		after = rows[len(rows)-1]
	}
	return selected, after, nil
}

// Preflight and writes share one timeout. Stop following admission cancellation
// only at the last gate, before the first marker. Process shutdown still applies.
func repairLifetime(parent, admissionCtx context.Context) (context.Context, func() error, context.CancelFunc) {
	ctx, cancel := context.WithTimeout(parent, 15*time.Minute)
	stop := context.AfterFunc(admissionCtx, cancel)
	admit := func() error {
		// The callback may already be scheduled, or cancellation may have
		// won the race before the callback ran. Refuse in either case.
		if !stop() {
			cancel()
			return context.Canceled
		}
		if err := admissionCtx.Err(); err != nil {
			cancel()
			return err
		}
		return ctx.Err()
	}
	return ctx, admit, func() {
		stop()
		cancel()
	}
}

// Normal selectors already fence all started/failed IDs. Serialize explicit
// repairs across processes as well. Closing this session releases the lock.
func repairHistory(parent, admissionCtx context.Context, cfg Config, claims *currentClaims, req repairRequest) error {
	if err := admissionCtx.Err(); err != nil {
		return err
	}
	if cfg.HistoryStoragePolicy == nil || cfg.PressureGuard == nil || cfg.ReadinessGuard == nil ||
		cfg.NetworkPassphrase != network.PublicNetworkPassphrase || cfg.Client.Database() != "stellar_hubble_v2" {
		return fmt.Errorf("repair requires the guarded mainnet publisher")
	}
	ctx, admit, cancel := repairLifetime(parent, admissionCtx)
	defer cancel()
	conn, err := pgx.Connect(ctx, cfg.DatabaseURL)
	if err != nil {
		return fmt.Errorf("repair catalog connection unavailable")
	}
	defer conn.Close(ctx)
	var locked bool
	err = conn.QueryRow(ctx, "SELECT pg_try_advisory_lock(hashtextextended('stellaratlas-hubble-history-repair',0))").Scan(&locked)
	if err != nil || !locked {
		return fmt.Errorf("exclusive repair lock unavailable")
	}
	netID := network.ID(cfg.NetworkPassphrase)
	read := func(ctx context.Context) (catalog.Batch, uint32, error) {
		var b catalog.Batch
		var tip uint32
		err := conn.QueryRow(ctx, repairSourceSQL, req.batchID, netID[:]).Scan(&b.ID, &b.StartLedger, &b.EndLedger,
			&b.LedgerCount, &b.StorageKey, &b.SourceSHA256, &tip)
		if err != nil || !req.matches(b, tip, cfg.MinimumStartLedger) || overlapsOutage(b, cfg.CurrentOutage) {
			return catalog.Batch{}, 0, fmt.Errorf("missing, changed, overlapping or non-historical repair source")
		}
		return b, tip, nil
	}
	batch, tip, err := read(ctx)
	if err != nil {
		return err
	}
	claims.observeTip(tip)
	ok, err := claims.reserve(batch, false)
	if err != nil || !ok {
		return fmt.Errorf("repair target is active, resolved or in the tip window")
	}
	admitted := false
	defer func() {
		if admitted {
			claims.finish(batch)
		} else {
			claims.release(batch)
		}
	}()
	path, err := sourcePath(cfg.StorageRoot, batch.StorageKey)
	if err != nil {
		return err
	}
	id := clickhouse.BatchIdentity{ID: batch.ID, SourceSHA256: batch.SourceSHA256, StartLedger: batch.StartLedger, EndLedger: batch.EndLedger}
	verify := func(ctx context.Context) error {
		if err := cfg.Client.CheckHistoricalBulkReserve(ctx, *cfg.HistoryStoragePolicy, cfg.WorkerCount-1); err != nil {
			return err
		}
		// Same connection as the lock: a lost session must fail closed.
		current, _, err := read(ctx)
		if err != nil || current != batch {
			return fmt.Errorf("repair catalog identity or lock changed")
		}
		return cfg.Client.CheckRepairAttempt(ctx, id, req.updatedMicros, req.status)
	}
	if err := repairAdmission(ctx, cfg, false, verify); err != nil {
		return err
	}
	if !req.prefix {
		if err := cfg.Client.VerifyRepairEmpty(ctx, id); err != nil {
			return err
		}
	}
	limits := cfg.WriterLimits
	limits.MaximumPendingInserts, limits.MaximumPendingInsertBytes = 0, 0
	limits.RecoveryNamespace = fmt.Sprintf("history-v1-%d", req.updatedMicros)
	limits.RecoveryIngestedAt = time.UnixMicro(req.updatedMicros).UTC()
	receipt, err := ingestion.File(ctx, cfg.Client, ingestion.Request{
		Path: path, BatchID: batch.ID, SourceSHA256: batch.SourceSHA256,
		ExpectedStart: batch.StartLedger, MaximumEnd: batch.EndLedger,
		NetworkPassphrase: cfg.NetworkPassphrase, DecodeLimits: cfg.DecodeLimits,
		WriterLimits: limits, Publisher: cfg.Publisher, CheckOnly: req.mode == "check",
		ResumePrefix: req.prefix,
		RepairGate: func(ctx context.Context) error {
			if err := repairAdmission(ctx, cfg, true, verify); err != nil {
				return err
			}
			if err := admit(); err != nil {
				return err
			}
			admitted = req.mode == "apply"
			return nil
		},
	})
	if err != nil {
		return fmt.Errorf("batch=%s: %w", batch.ID, err)
	}
	if req.mode == "apply" {
		complete, err := cfg.Client.BatchComplete(ctx, batch.ID, batch.SourceSHA256)
		if err != nil || !complete {
			return fmt.Errorf("batch=%s completion unconfirmed after write; inspect before further action", batch.ID)
		}
	}
	if cfg.PressureGuard.Log != nil {
		cfg.PressureGuard.Log("history-repair-"+req.mode+"-passed", fmt.Sprintf("batch=%s range=%d..%d rows=%d", batch.ID, batch.StartLedger, batch.EndLedger, receipt.RowCount))
	}
	return nil
}

// Use the ordinary bounded warehouse/pressure gate before checking the
// retained source and failed attempt. Recheck controls after those reads.
func repairAdmission(parent context.Context, cfg Config, afterPreview bool, verify func(context.Context) error) error {
	if cfg.ReadinessGuard == nil || cfg.PressureGuard == nil {
		return fmt.Errorf("repair requires warehouse and pressure admission")
	}
	ctx, cancel := context.WithTimeout(parent, 20*time.Second)
	defer cancel()
	controls := func() error {
		select {
		case <-cfg.Drain:
			return fmt.Errorf("publisher draining")
		default:
		}
		if cfg.HistoryAdmissionHold.blocked() {
			return fmt.Errorf("history admission held")
		}
		return ctx.Err()
	}
	if err := controls(); err != nil {
		return err
	}
	if afterPreview {
		if err := cfg.ReadinessGuard.wait(ctx, true); err != nil {
			return err
		}
	}
	if err := waitUnheldBatchAdmission(ctx, cfg); err != nil {
		return err
	}
	if err := controls(); err != nil {
		return err
	}
	if err := verify(ctx); err != nil {
		return err
	}
	// Don't wait on a fresh failure with an already checked attempt in hand.
	// Refuse this pass; any later pass must read the exact attempt again.
	g := cfg.ReadinessGuard
	g.mu.Lock()
	ready := g.failure == nil && g.running == nil && time.Now().Before(g.freshUntil)
	g.mu.Unlock()
	if !ready {
		return fmt.Errorf("warehouse readiness lost during repair checks")
	}
	return controls()
}

func overlapsOutage(b catalog.Batch, scope *catalog.CurrentOutage) bool {
	return scope != nil && b.StartLedger <= scope.End && b.EndLedger >= scope.Start
}

func (r repairRequest) matches(b catalog.Batch, tip, minimum uint32) bool {
	return b.ID == r.batchID && b.SourceSHA256 == r.digest && b.StorageKey != "" &&
		b.StartLedger >= max(2, minimum) && b.EndLedger >= b.StartLedger && b.LedgerCount >= 64 && b.LedgerCount <= 1024 &&
		b.LedgerCount == b.EndLedger-b.StartLedger+1 && tip >= b.EndLedger && tip-b.EndLedger >= currentWindowLedgers
}

const repairSourceSQL = `
SELECT b.id::text,b.start_ledger,b.end_ledger,b.ledger_count,d.storage_key,encode(d.output_sha256,'hex'),
       (SELECT max(end_ledger) FROM full_history_ledger_close_meta_batch WHERE network_passphrase_hash=$2)
FROM full_history_ledger_close_meta_batch b
JOIN full_history_ledger_close_meta_dataset d ON d.batch_id=b.id AND d.network_passphrase_hash=$2
WHERE b.id=$1 AND b.network_passphrase_hash=$2 AND d.dataset='ledger-close-meta'
  AND b.processed_at IS NOT NULL AND isfinite(b.processed_at) AND octet_length(b.processing_manifest_sha256)=32
  AND d.representation='lossless-replay' AND d.record_count=b.ledger_count AND d.output_bytes>0
  AND NOT EXISTS (SELECT 1 FROM full_history_ledger_close_meta_batch other
      WHERE other.network_passphrase_hash=$2 AND other.id<>b.id
        AND other.start_ledger BETWEEN b.start_ledger-1023 AND b.end_ledger AND other.end_ledger>=b.start_ledger)`
