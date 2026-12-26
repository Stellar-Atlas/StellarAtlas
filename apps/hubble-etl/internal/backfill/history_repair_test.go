package backfill

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stellar/stellar-etl/v2/stellaratlas-hubble/internal/catalog"
	"github.com/stellar/stellar-etl/v2/stellaratlas-hubble/internal/clickhouse"
)

func TestRepairIsSinglePinnedHistoricalAttempt(t *testing.T) {
	id, sha := "11111111-1111-4111-8111-111111111111", strings.Repeat("a", 64)
	raw := "check:" + id + ":failed:1234567890123456:" + sha
	for _, bad := range []string{raw + " ", raw + "," + raw, strings.Replace(raw, "failed", "complete", 1), strings.Replace(raw, "check", "retry", 1), raw[1:], raw[:len(raw)-1]} {
		if _, err := parseRepair(bad); err == nil {
			t.Fatal("accepted unpinned request")
		}
	}
	req, err := parseRepair(raw)
	if err != nil {
		t.Fatal(err)
	}
	b := currentWorkerTestBatch(id, 100, 163, sha)
	if !req.matches(b, 4259, 100) || req.matches(b, 4258, 100) || req.matches(b, 4259, 101) ||
		req.matches(currentWorkerTestBatch(id, 100, 163, strings.Repeat("b", 64)), 4259, 100) {
		t.Fatal("immutable range or current window mismatch")
	}
	b.LedgerCount--
	if req.matches(b, 4259, 100) {
		t.Fatal("accepted inconsistent source count")
	}
}

func TestRepairRefusalContinuesNormalHistoryWithoutRetry(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	var attempts atomic.Int32
	var refused, pending atomic.Bool
	io := currentWorkerIO{
		admit: func(context.Context, bool) error { return nil },
		repair: func(context.Context, context.Context, *currentClaims) error {
			attempts.Add(1)
			return errors.New("surviving rows")
		},
		notice: func(current bool, event string, err error) {
			if current {
				return
			}
			if event == "history-repair-refused" {
				refused.Store(true)
			}
			if event == "history-incomplete" {
				pending.Store(true)
				cancel()
			}
		},
		recent:  func(context.Context) ([]catalog.Batch, error) { return nil, nil },
		history: func(context.Context) ([]catalog.Batch, error) { return nil, nil },
		states: func(context.Context, []string) (clickhouse.BatchAdmissionSnapshot, error) {
			return emptyCurrentWorkerState(), nil
		},
		allStates: func(context.Context) (clickhouse.BatchAdmissionSnapshot, error) {
			return clickhouse.BatchAdmissionSnapshot{Incomplete: map[string]string{"failed": "digest"}, NeedsReview: 1}, nil
		},
		wait: func(ctx context.Context) error { <-ctx.Done(); return ctx.Err() },
	}
	_, err := runCurrentWorkers(ctx, Config{WorkerCount: 2, HistoryRepair: "auto"}, io)
	if !errors.Is(err, context.Canceled) || attempts.Load() != 1 || !refused.Load() || !pending.Load() {
		t.Fatalf("repair refusal stopped normal history: attempts=%d refused=%t pending=%t err=%v", attempts.Load(), refused.Load(), pending.Load(), err)
	}
}

func TestRepairSiblingFailureStopsPreviewButNotAdmittedWrite(t *testing.T) {
	for _, phase := range []string{"preview", "admitted"} {
		t.Run(phase, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
			defer cancel()
			started := make(chan struct{})
			failure := errors.New("current lane metadata failed")
			io := currentWorkerIO{
				admit: func(ctx context.Context, current bool) error {
					if !current {
						return nil
					}
					select {
					case <-started:
						return failure
					case <-ctx.Done():
						return ctx.Err()
					}
				},
				repair: func(parent, admissionCtx context.Context, _ *currentClaims) error {
					op, admit, done := repairLifetime(parent, admissionCtx)
					defer done()
					if phase == "admitted" {
						if err := admit(); err != nil {
							t.Errorf("unexpected admission failure: %v", err)
						}
					}
					close(started)
					<-admissionCtx.Done()
					if parent.Err() != nil {
						t.Error("worker did not signal admission stop independently of shutdown")
					}
					if phase == "admitted" {
						if op.Err() != nil {
							t.Error("sibling failure interrupted an admitted write")
						}
						cancel()
						if op.Err() == nil {
							t.Error("process shutdown did not cancel admitted write")
						}
						return nil
					}
					if err := admit(); !errors.Is(err, context.Canceled) {
						t.Errorf("repair passed final gate after sibling failure: %v", err)
					}
					<-op.Done()
					if parent.Err() != nil {
						t.Error("preview waited for shutdown to stop")
					}
					return op.Err()
				},
			}
			if _, err := runCurrentWorkers(ctx, Config{WorkerCount: 2, HistoryRepair: "auto"}, io); !errors.Is(err, failure) {
				t.Fatalf("missing sibling failure: %v", err)
			}
		})
	}
}

func TestAutomaticRepairSkipsPreviouslyExaminedRanges(t *testing.T) {
	first := "11111111-1111-4111-8111-111111111111"
	second := "22222222-2222-4222-8222-222222222222"
	rows := []string{"100:" + first + ":failed:1234567890123456:" + strings.Repeat("a", 64), "164:" + second + ":started:1234567890123456:" + strings.Repeat("b", 64)}
	seen := map[string]bool{}
	if _, cursor, err := nextRepair(append(rows, "partial"), seen); cursor != "" || err == nil || len(seen) > 0 {
		t.Fatal("selected from broken page")
	}
	for index, want := range []string{first, first, second} {
		req, cursor, err := nextRepair(rows, seen)
		if err != nil || cursor == "" || req.batchID != want || req.mode != "apply" {
			t.Fatalf("wrong repair pin: %+v, %s, %v", req, cursor, err)
		}
		// A transient first refusal isn't remembered; an actual survivor is.
		if index != 0 {
			seen[want] = true
		}
	}
	if req, cursor, err := nextRepair(rows, seen); err != nil || req.batchID != "" || cursor != "" {
		t.Fatal("repeated a potentially partial repair")
	}
	full := make([]string, 256)
	for i := range full {
		full[i] = rows[0]
	}
	if req, cursor, err := nextRepair(full, seen); err != nil || req.batchID != "" || cursor != full[255] {
		t.Fatal("exhausted partial page prevented forward progress")
	}
}

func TestRepairOnlyExcludesOverlappingOutage(t *testing.T) {
	scope := &catalog.CurrentOutage{Start: 100, End: 199}
	for _, tc := range []struct {
		start, end uint32
		blocked    bool
	}{
		{2, 99, false}, {200, 263, false}, {80, 100, true}, {199, 290, true}, {100, 199, true}, {2, 300, true},
	} {
		b := catalog.Batch{StartLedger: tc.start, EndLedger: tc.end}
		if overlapsOutage(b, scope) != tc.blocked || overlapsOutage(b, nil) {
			t.Fatal(tc)
		}
	}
}

func TestRepairAdmissionReprobesAfterPreviewAndFailsClosed(t *testing.T) {
	for _, tc := range []string{"ready", "no-guard", "not-ready", "pressure", "hold", "drain", "lost-readiness", "changed-attempt"} {
		t.Run(tc, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			drain := make(chan struct{})
			probes, pressureChecks, verified := 0, 0, 0
			held := false
			unavailable := errors.New("warehouse not ready")
			guard := &WarehouseReadinessGuard{
				Probe: func(context.Context) error {
					probes++
					if tc == "not-ready" && probes == 2 {
						cancel()
						return unavailable
					}
					return nil
				},
				HealthyFor: time.Hour,
			}
			cfg := Config{
				Drain: drain, ReadinessGuard: guard,
				HistoryAdmissionHold: &HistoryAdmissionHold{MarkerPath: "/run/test/hold", probe: func(string) string {
					if held {
						return "operator hold"
					}
					return ""
				}},
				PressureGuard: &PressureGuard{read: func(path string) ([]byte, error) {
					if path == "/proc/pressure/io" {
						pressureChecks++
						if tc == "pressure" && pressureChecks == 2 {
							return []byte("some avg10=2\nfull avg10=2\n"), nil
						}
						return []byte("some avg10=0\nfull avg10=0\n"), nil
					}
					return []byte("0 0"), nil
				}, wait: func(context.Context) error { return errors.New("blocked by pressure") }},
			}
			verify := func(context.Context) error {
				verified++
				if verified == 2 {
					switch tc {
					case "drain":
						close(drain)
					case "hold":
						held = true
					case "lost-readiness":
						guard.Invalidate(&clickhouse.RequestError{Err: unavailable})
					case "changed-attempt":
						return errors.New("original failure no longer matches")
					}
				}
				return nil
			}
			if err := repairAdmission(ctx, cfg, false, verify); err != nil || probes != 1 || verified != 1 {
				t.Fatalf("first gate failed: %v", err)
			}
			if tc == "no-guard" {
				cfg.ReadinessGuard = nil
			}
			err := repairAdmission(ctx, cfg, true, verify)
			if (tc == "ready") != (err == nil) {
				t.Fatalf("final gate: %v", err)
			}
			if tc != "no-guard" && probes != 2 {
				t.Fatalf("reused pre-preview readiness, probes=%d", probes)
			}
			switch tc {
			case "no-guard", "not-ready", "pressure":
				if verified != 1 {
					t.Fatal("attempt validated despite refusal")
				}
			default:
				if pressureChecks != 2 || verified != 2 {
					t.Fatal("missed pressure or attempt validation")
				}
			}
		})
	}
}

func TestRepairRequiresProcessedCanonicalSource(t *testing.T) {
	for _, required := range []string{"b.processed_at IS NOT NULL", "isfinite(b.processed_at)", "octet_length(b.processing_manifest_sha256)=32",
		"d.dataset='ledger-close-meta'", "d.representation='lossless-replay'", "d.record_count=b.ledger_count", "d.output_bytes>0"} {
		if !strings.Contains(repairSourceSQL, required) {
			t.Fatal("missing source guard", required)
		}
	}
	req := repairRequest{batchID: "id", digest: strings.Repeat("a", 64)}
	for _, count := range []uint32{63, 64, 1024, 1025} {
		b := currentWorkerTestBatch(req.batchID, 100, 99+count, req.digest)
		if req.matches(b, 10000, 0) != (count >= 64 && count <= 1024) {
			t.Fatalf("invalid ledger count result for %d", count)
		}
	}
}
