package backfill

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/Stellar-Atlas/StellarAtlas/apps/full-history-etl/pkg/lcmbatch"
	"github.com/stellar/stellar-etl/v2/stellaratlas-hubble/internal/catalog"
	"github.com/stellar/stellar-etl/v2/stellaratlas-hubble/internal/clickhouse"
	"github.com/stellar/stellar-etl/v2/stellaratlas-hubble/internal/ingestion"
	"github.com/stellar/stellar-etl/v2/stellaratlas-hubble/internal/publication"
)

const recentBatchAdmissionTimeout = 30 * time.Second

type Config struct {
	Client                       *clickhouse.Client
	DatabaseURL                  string
	NetworkPassphrase            string
	StorageRoot                  string
	WorkerCount                  int
	DecodeLimits                 lcmbatch.Limits
	WriterLimits                 clickhouse.WriterLimits
	MaximumBatches               int
	RecentBatches                int
	RefreshStaleSelection        bool
	MinimumStartLedger           uint32
	PriorityBatchID              string
	PressureGuard                *PressureGuard
	BaselineHistoryPressureGuard *PressureGuard
	HistoryAdmissionHold         *HistoryAdmissionHold
	HistoryStoragePolicy         *clickhouse.HistoricalStoragePolicy
	CurrentWriteBudgetBytes      uint64
	CurrentWriteMinimumLedger    uint32
	CurrentOutage                *catalog.CurrentOutage
	ReadinessGuard               *WarehouseReadinessGuard
	Publisher                    *publication.WarehousePublisher
	OnProgress                   func(Summary)
	Drain                        <-chan struct{}
}

type Failure struct {
	BatchID     string `json:"batchId"`
	StartLedger uint32 `json:"startLedger"`
	Error       string `json:"error"`
}

type Summary struct {
	CatalogBatches           int       `json:"catalogBatches"`
	CompletedBatches         int       `json:"completedBatches"`
	FailedBatches            int       `json:"failedBatches"`
	IngestedBatches          int       `json:"ingestedBatches"`
	IngestedLedgers          uint64    `json:"ingestedLedgers"`
	IngestedRows             uint64    `json:"ingestedRows"`
	LastCompletedBatchID     string    `json:"lastCompletedBatchId,omitempty"`
	LastCompletedStartLedger uint32    `json:"lastCompletedStartLedger,omitempty"`
	LastCompletedEndLedger   uint32    `json:"lastCompletedEndLedger,omitempty"`
	Failures                 []Failure `json:"failures,omitempty"`
}

type result struct {
	batch   catalog.Batch
	receipt ingestion.Receipt
	err     error
}

func Cycle(ctx context.Context, config Config) (Summary, error) {
	var summary Summary
	if config.Client == nil {
		return summary, fmt.Errorf("ClickHouse client is required")
	}
	if config.WorkerCount < 1 || config.WorkerCount > 64 {
		return summary, fmt.Errorf("worker count must be between 1 and 64")
	}
	if err := ValidateBatchScheduling(config.MaximumBatches, config.RecentBatches); err != nil {
		return summary, err
	}
	var pending []catalog.Batch
	for {
		if err := waitBatchAdmission(ctx, config); err != nil {
			return summary, err
		}
		batches, err := catalog.Load(
			ctx,
			config.DatabaseURL,
			config.NetworkPassphrase,
		)
		if err != nil {
			return summary, err
		}
		summary.CatalogBatches = len(batches)
		var completed, incomplete map[string]string
		if config.RecentBatches > 0 {
			// Frequent head refresh never blindly replays partial or failed writes.
			state, stateErr := config.Client.BatchAdmissionState(ctx)
			err = stateErr
			completed = state.Completed
			incomplete = state.Incomplete
		} else {
			completed, err = config.Client.CompletedBatches(ctx)
		}
		if err != nil {
			return summary, fmt.Errorf("read warehouse completion state: %w", err)
		}
		// Do not select from metadata loaded before a newly raised hold. A later
		// admission reloads it after the hold, including in one-shot mode.
		if config.HistoryAdmissionHold.blocked() {
			continue
		}
		selected, completedCount, err := selectPendingBatches(
			batches, completed, config.PriorityBatchID, config.MaximumBatches, config.MinimumStartLedger, config.RecentBatches, incomplete,
		)
		if err != nil {
			return summary, err
		}
		summary.CompletedBatches = completedCount
		pending = selected
		break
	}
	if len(pending) == 0 {
		return summary, nil
	}

	selectionStartedAt := time.Now()
	dispatchCtx, cancelDispatch := context.WithCancel(ctx)
	defer cancelDispatch()
	jobs := make(chan catalog.Batch)
	results := make(chan result)
	var workers sync.WaitGroup
	for i := 0; i < config.WorkerCount; i++ {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for batch := range jobs {
				if err := waitBatchAdmission(dispatchCtx, config); err != nil {
					return
				}
				if dispatchCtx.Err() != nil {
					return
				}
				if shouldRefreshSelection(config, time.Since(selectionStartedAt)) {
					cancelDispatch()
					return
				}
				path, err := sourcePath(config.StorageRoot, batch.StorageKey)
				var receipt ingestion.Receipt
				if err == nil {
					receipt, err = ingestion.File(ctx, config.Client, ingestion.Request{
						Path:              path,
						BatchID:           batch.ID,
						SourceSHA256:      batch.SourceSHA256,
						ExpectedStart:     batch.StartLedger,
						MaximumEnd:        batch.EndLedger,
						NetworkPassphrase: config.NetworkPassphrase,
						DecodeLimits:      config.DecodeLimits,
						WriterLimits:      config.WriterLimits,
						Publisher:         config.Publisher,
					})
				}
				if config.ReadinessGuard != nil {
					config.ReadinessGuard.Invalidate(err)
				}
				select {
				case results <- result{batch: batch, receipt: receipt, err: err}:
				case <-ctx.Done():
					return
				}
			}
		}()
	}
	go func() {
		defer close(jobs)
		for _, batch := range pending {
			select {
			case jobs <- batch:
			case <-dispatchCtx.Done():
				return
			}
		}
	}()
	go func() {
		workers.Wait()
		close(results)
	}()

	for item := range results {
		if item.err != nil {
			summary.FailedBatches++
			if len(summary.Failures) < 100 {
				summary.Failures = append(summary.Failures, Failure{
					BatchID:     item.batch.ID,
					StartLedger: item.batch.StartLedger,
					Error:       item.err.Error(),
				})
			}
			continue
		}
		if item.receipt.Skipped {
			summary.CompletedBatches++
			continue
		}
		summary.IngestedBatches++
		summary.IngestedLedgers += uint64(item.receipt.LedgerCount)
		summary.IngestedRows += item.receipt.RowCount
		summary.LastCompletedBatchID = item.batch.ID
		summary.LastCompletedStartLedger = item.batch.StartLedger
		summary.LastCompletedEndLedger = item.batch.EndLedger
		if config.OnProgress != nil {
			config.OnProgress(summary)
		}
	}
	if err := ctx.Err(); err != nil {
		return summary, err
	}
	return summary, nil
}

func shouldRefreshSelection(config Config, selectionAge time.Duration) bool {
	return config.RefreshStaleSelection &&
		config.RecentBatches > 0 &&
		selectionAge >= recentBatchAdmissionTimeout
}

func sourcePath(root, storageKey string) (string, error) {
	absoluteRoot, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	if filepath.IsAbs(storageKey) {
		return "", fmt.Errorf("catalog storage key must be relative")
	}
	cleanKey := filepath.Clean(storageKey)
	if cleanKey == "." || cleanKey == ".." ||
		strings.HasPrefix(cleanKey, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("catalog storage key escapes the storage root")
	}
	candidate := filepath.Join(absoluteRoot, cleanKey)
	relative, err := filepath.Rel(absoluteRoot, candidate)
	if err != nil || relative == ".." ||
		strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return "", fmt.Errorf("catalog storage key escapes the storage root")
	}
	return candidate, nil
}
