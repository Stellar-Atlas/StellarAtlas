package backfill

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/stellar/stellar-etl/v2/stellaratlas-hubble/internal/catalog"
	"github.com/stellar/stellar-etl/v2/stellaratlas-hubble/internal/clickhouse"
	"github.com/stellar/stellar-etl/v2/stellaratlas-hubble/internal/ingestion"
)

func TestCurrentOutageValidatesBeforeClaimAndPages(t *testing.T) {
	digest := strings.Repeat("a", 64)
	first := currentWorkerTestBatch("old", 100, 163, digest)
	scope := catalog.CurrentOutage{Start: 100, End: 10000}
	s := laneSelection{current: true, claims: newCurrentClaims(), minimum: 100, maximum: 128}
	s.claims.observeTip(20000)
	rows := []catalog.Batch{first}
	state := emptyCurrentWorkerState()
	io := currentWorkerIO{
		outage: func(context.Context, uint32) ([]catalog.Batch, error) { return rows, nil },
		states: func(context.Context, []string) (clickhouse.BatchAdmissionSnapshot, error) { return state, nil },
	}
	for _, bad := range []func(*catalog.Batch){
		func(b *catalog.Batch) { b.LedgerCount-- },
		func(b *catalog.Batch) { b.StorageKey = "" },
		func(b *catalog.Batch) { b.StartLedger--; b.EndLedger-- },
		func(b *catalog.Batch) { b.EndLedger = 228; b.LedgerCount = 129 },
		func(b *catalog.Batch) { b.SourceSHA256 = "" },
	} {
		rows[0] = first
		bad(&rows[0])
		if _, ok, err := s.outageCandidate(t.Context(), io, scope); err == nil || ok || len(s.claims.active) != 0 {
			t.Fatalf("invalid record accepted: %+v", rows)
		}
	}
	rows[0] = first
	state.Incomplete[first.ID] = digest
	if _, ok, err := s.outageCandidate(t.Context(), io, scope); ok || err != nil {
		t.Fatal("incomplete batch reconsidered", err)
	}
	state.Incomplete[first.ID] = strings.Repeat("b", 64)
	if _, ok, err := s.outageCandidate(t.Context(), io, scope); ok || err == nil {
		t.Fatal("changed digest accepted")
	}
	rows = nil
	for i := uint32(0); i < catalog.OutagePageSize; i++ {
		start := 100 + 64*i
		b := currentWorkerTestBatch(fmt.Sprint(i), start, start+63, digest)
		state.Completed[b.ID] = digest
		rows = append(rows, b)
	}
	next := rows[len(rows)-1].EndLedger + 1
	if _, ok, err := s.outageCandidate(t.Context(), io, scope); ok || err != nil || s.outageCursor != next {
		t.Fatalf("page cursor=%d err=%v", s.outageCursor, err)
	}
	rows = []catalog.Batch{currentWorkerTestBatch("next", next, next+63, digest)}
	if got, ok, err := s.outageCandidate(t.Context(), io, scope); !ok || err != nil || got != rows[0] {
		t.Fatal("missed second page", got, err)
	}
}

func TestCurrentOutageYieldsToTip(t *testing.T) {
	digest := strings.Repeat("a", 64)
	outage := currentWorkerTestBatch("old", 100, 163, digest)
	tip := currentWorkerTestBatch("tip", 10000, 10063, digest)
	for _, tc := range []struct {
		name                                string
		wantProbes, wantAttempts, wantWaits int
	}{
		{"tip first", 0, 0, 0}, {"tip arrives during lookup", 1, 0, 0}, {"low space", 1, 0, 1}, {"mid-write refusal", 1, 1, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), time.Second)
			defer cancel()
			cfg := Config{WorkerCount: 2, CurrentOutage: &catalog.CurrentOutage{Start: 100, End: 163}, CurrentWriteMinimumLedger: 100}
			probes, attempts, waits, tips := 0, 0, 0, 0
			ready := tc.name == "tip first"
			io := currentWorkerIO{
				admit: func(ctx context.Context, current bool) error {
					if !current {
						<-ctx.Done()
						return ctx.Err()
					}
					return nil
				},
				recent: func(context.Context) ([]catalog.Batch, error) { return []catalog.Batch{tip}, nil },
				states: func(_ context.Context, ids []string) (clickhouse.BatchAdmissionSnapshot, error) {
					st := emptyCurrentWorkerState()
					if !ready {
						st.Completed[tip.ID] = digest
					}
					return st, nil
				},
				outage: func(context.Context, uint32) ([]catalog.Batch, error) {
					probes++
					if tc.name == "tip arrives during lookup" {
						ready = true
					}
					return []catalog.Batch{outage}, nil
				},
				currentCapacity: func(context.Context) error {
					if !ready && tc.name == "low space" {
						return clickhouse.ErrCurrentBulkHeadroom
					}
					return nil
				},
				wait: func(context.Context) error { waits++; ready = true; return nil },
				ingestOutage: func(_ context.Context, b catalog.Batch) (ingestion.Receipt, error) {
					if b != outage {
						t.Errorf("wrong outage batch: %v", b)
					}
					attempts++
					ready = true
					return ingestion.Receipt{}, clickhouse.ErrCurrentBulkHeadroom
				},
				ingestCurrent: func(_ context.Context, b catalog.Batch) (ingestion.Receipt, error) {
					if b != tip {
						t.Errorf("wrong tip batch: %v", b)
					}
					tips++
					cancel()
					return ingestion.Receipt{}, nil
				},
			}
			summary, err := runCurrentWorkers(ctx, cfg, io)
			if !errors.Is(err, context.Canceled) || tips != 1 || probes != tc.wantProbes || attempts != tc.wantAttempts || waits != tc.wantWaits || int(summary.FailedBatches) != attempts {
				t.Fatalf("tips=%d probes=%d attempts=%d waits=%d summary=%+v err=%v", tips, probes, attempts, waits, summary, err)
			}
		})
	}
}
