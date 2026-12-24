package backfill

import (
	"context"
	"fmt"
	"time"

	"github.com/stellar/stellar-etl/v2/stellaratlas-hubble/internal/catalog"
)

// Only explicitly scoped batches belong to the metered worker. Neither
// ordinary nor aged-out history may race to publish the same source.
func (s *laneSelection) excluded(b catalog.Batch) bool {
	return s.exclude != nil && b.StartLedger >= s.exclude.Start && b.EndLedger <= s.exclude.End
}

// The current selector is owned by worker zero. Always try normal work first.
// An unavailable optional page must not stop the current worker or enter a
// capacity wait. Failed attempts are still fenced by the shared claims and DB.
func (s *laneSelection) nextAdmission(ctx context.Context, io currentWorkerIO, cfg Config) (catalog.Batch, bool, bool, error) {
	b, found, err := s.next(ctx, io)
	scope := cfg.CurrentOutage
	if !s.current || found || err != nil || scope == nil || s.outageStopped || io.outage == nil ||
		io.currentCapacity == nil || io.ingestOutage == nil || cfg.HistoryAdmissionHold.blocked() ||
		time.Since(s.lastOutageProbe) < 15*time.Second {
		return b, found, false, err
	}
	s.lastOutageProbe = time.Now()
	probe, cancel := context.WithTimeout(ctx, agedOutProbeBudget)
	defer cancel()
	candidate, ok, probeErr := s.outageCandidate(probe, io, *scope)
	if probeErr != nil {
		if io.notice != nil {
			io.notice(true, "outage-deferred", fmt.Errorf("bounded outage admission refused: %T", probeErr))
		}
		return catalog.Batch{}, false, false, ctx.Err()
	}
	if !ok {
		return catalog.Batch{}, false, false, nil
	}
	// The tip may have advanced while looking up the optional page.
	b, found, err = s.next(ctx, io)
	if found || err != nil {
		s.release(candidate)
		return b, found, false, err
	}
	return candidate, true, true, nil
}

func (s *laneSelection) outageCandidate(ctx context.Context, io currentWorkerIO, scope catalog.CurrentOutage) (catalog.Batch, bool, error) {
	cursor := max(s.outageCursor, scope.Start)
	rows, err := io.outage(ctx, cursor)
	if err != nil {
		return catalog.Batch{}, false, err
	}
	if err = scope.ValidateBatches(cursor, rows); err != nil {
		return catalog.Batch{}, false, err
	}
	ids := make([]string, len(rows))
	for i, b := range rows {
		ids[i] = b.ID
	}
	state, err := io.states(ctx, ids)
	if err != nil {
		return catalog.Batch{}, false, err
	}
	pending, _, err := selectPendingBatches(rows, state.Completed, "", 0, s.minimum, 0, state.Incomplete)
	if err != nil {
		return catalog.Batch{}, false, err
	}
	for _, b := range pending {
		if ctx.Err() != nil {
			return catalog.Batch{}, false, ctx.Err()
		}
		// False here means the already-aged side of the normal 4,096
		// boundary. Keep exactly the same immutable claim/owner checks.
		ok, err := s.claims.reserve(b, false)
		if ok || err != nil {
			return b, ok, err
		}
	}
	// Cursor is only a scan hint. Wrap after the last page to find source
	// records captured behind it; restart derives progress from manifests.
	s.outageCursor = scope.Start
	if len(rows) == catalog.OutagePageSize && rows[len(rows)-1].EndLedger < scope.End {
		s.outageCursor = rows[len(rows)-1].EndLedger + 1
	}
	return catalog.Batch{}, false, nil
}
