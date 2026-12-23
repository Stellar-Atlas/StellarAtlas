package clickhouse

import (
	"context"
	"errors"
	"log"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

var (
	errReadMemoryRefused = errors.New("ClickHouse server exception 241")
	errStartMarkerAbsent = errors.New("ClickHouse server exception 241: initial marker absent")
)

type firstMarkerKey struct{}

func explicitMemoryRefusal(response *http.Response) bool {
	const key = "X-ClickHouse-Exception-Code"
	codes := response.Header.Values(key)
	return response.StatusCode == http.StatusInternalServerError &&
		len(codes) == 1 && codes[0] == "241" && len(response.Trailer.Values(key)) == 0
}

// Only the first synchronous status INSERT of a guarded, unprojected source
// qualifies. No data rows have been submitted. The retry uses the same budget,
// consumes a second status slot, and cannot request another reconciliation.
func (c *Client) writeBatchStatus(ctx context.Context, status BatchStatus, query string, payload []byte) error {
	budget, _ := ctx.Value(currentWriteBudgetKey{}).(*currentWriteBudget)
	if status.Status == "started" && budget != nil && budget.unused() &&
		status.LedgerCount >= 64 && status.LedgerCount <= 128 && status.StartLedger > 0 &&
		status.EndLedger >= status.StartLedger && status.EndLedger-status.StartLedger+1 == status.LedgerCount &&
		status.RowCount == 0 && len(status.ExpectedDatasetRows) == 0 && status.ProjectionContract == "" && status.Error == "" {
		first := context.WithValue(ctx, firstMarkerKey{}, status)
		_, err := c.execute(first, query, nil, payload)
		// The disk probe can itself be refused before the INSERT is sent.
		if !errors.Is(err, errStartMarkerAbsent) &&
			!(errors.Is(err, errReadMemoryRefused) && c.reconcileFirstMarker(first, query)) {
			return err
		}
		log.Printf(`{"event":"current-start-retry","batchId":%q,"reason":"memory-refusal-marker-absent"}`, status.BatchID)
	}
	_, err := c.execute(ctx, query, nil, payload)
	return err
}

func (b *currentWriteBudget) unused() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.dataChecks == 0 && b.statusChecks == [currentWriteStatusKinds]uint8{} && !b.inFlight && !b.uncertain
}

// Keep the in-flight latch until a fresh local read proves no marker (including
// a failed or partial attempt) exists under this ID or any overlapping range.
// A stale result, failed read, cancellation or conflicting row is not evidence.
func (c *Client) reconcileFirstMarker(ctx context.Context, query string) bool {
	status, ok := ctx.Value(firstMarkerKey{}).(BatchStatus)
	if !ok || query != "INSERT INTO "+quoted(c.database)+"._ingestion_batches SETTINGS async_insert=0 FORMAT JSONEachRow" {
		return false
	}
	timer := time.NewTimer(30 * time.Second)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
	}
	check, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	params := url.Values{
		"param_batch": {status.BatchID},
		"param_start": {strconv.FormatUint(uint64(status.StartLedger), 10)},
		"param_end":   {strconv.FormatUint(uint64(status.EndLedger), 10)},
	}
	body, err := c.execute(check, "SELECT count() FROM "+quoted(c.database)+"._ingestion_batches"+
		" WHERE batch_id={batch:UUID} OR (start_ledger<={end:UInt32} AND end_ledger>={start:UInt32})"+
		" SETTINGS use_query_cache=0, max_threads=1, max_execution_time=3, max_memory_usage=67108864,"+
		" max_rows_to_read=524288, read_overflow_mode='throw', timeout_overflow_mode='throw'"+
		" FORMAT TabSeparated", params, nil)
	return err == nil && check.Err() == nil && string(body) == "0\n"
}
