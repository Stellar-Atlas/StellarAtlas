package clickhouse

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strconv"
	"strings"

	"github.com/stellar/stellar-etl/v2/stellaratlas-hubble/internal/schema"
)

var repairUUID = regexp.MustCompile("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

// ErrRepairNonEmpty signals a proven survivor, never an inconclusive read.
var ErrRepairNonEmpty = errors.New("repair range contains existing rows")

// A repair that started or failed may have submitted rows. Never schedule
// another automatic attempt, even after the service (or ClickHouse) restarts.
const HistoryRepairMarker = "[history-repair-v1] "

const repairEligible = "(status='failed' OR (status='started' AND updated_at <= now64(6,'UTC') - INTERVAL 24 HOUR))" +
	" AND NOT startsWith(error,'" + HistoryRepairMarker + "')"

const repairRead = " SETTINGS max_threads=1,max_execution_time=30,max_memory_usage=200000000," +
	"use_query_cache=0,read_overflow_mode='throw',timeout_overflow_mode='throw' FORMAT TabSeparated"

func repairCursor(row string) (string, string, error) {
	if len(row) <= 160 {
		fields := strings.Split(row, ":")
		if len(fields) == 5 && repairUUID.MatchString(fields[1]) &&
			(fields[2] == "failed" || fields[2] == "started") && digestPattern.MatchString(fields[4]) {
			start, startErr := strconv.ParseUint(fields[0], 10, 32)
			micros, timeErr := strconv.ParseUint(fields[3], 10, 63)
			if startErr == nil && start >= 2 && timeErr == nil && micros > 0 &&
				strconv.FormatUint(start, 10) == fields[0] && strconv.FormatUint(micros, 10) == fields[3] {
				return fields[0], fields[1], nil
			}
		}
	}
	return "", "", fmt.Errorf("invalid repair candidate cursor")
}

// RepairCandidates pages by numeric ledger and UUID. The last full row is the
// next cursor. A candidate is a hint only, never authority to write.
func (c *Client) RepairCandidates(ctx context.Context, after string) ([]string, error) {
	query := "SELECT concat(toString(start_ledger),':',toString(batch_id),':',toString(status),':',toString(toUnixTimestamp64Micro(updated_at)),':',source_sha256) FROM " +
		quoted(c.database) + "._ingestion_batches FINAL WHERE " + repairEligible
	params := url.Values{}
	if after != "" {
		start, id, err := repairCursor(after)
		if err != nil {
			return nil, err
		}
		query += " AND (start_ledger,batch_id) > ({after_start:UInt32},{after_batch:UUID})"
		params.Set("param_after_start", start)
		params.Set("param_after_batch", id)
	}
	query += " ORDER BY start_ledger,batch_id LIMIT 256" + repairRead
	body, err := c.execute(ctx, query, params, nil)
	if err != nil || len(body) == 0 {
		return nil, err
	}
	if body[len(body)-1] != '\n' || len(body) > 256*160 || strings.Count(string(body), "\n") > 256 {
		return nil, fmt.Errorf("invalid repair candidate page")
	}
	rows := strings.Split(string(body[:len(body)-1]), "\n")
	for _, row := range rows {
		if _, _, err := repairCursor(row); err != nil {
			return nil, err
		}
	}
	return rows, nil
}

func repairParameters(id BatchIdentity) (url.Values, error) {
	if !repairUUID.MatchString(id.ID) || !digestPattern.MatchString(id.SourceSHA256) ||
		id.StartLedger < 2 || id.EndLedger < id.StartLedger || id.EndLedger-id.StartLedger >= 1024 {
		return nil, fmt.Errorf("invalid repair identity or ledger bounds")
	}
	return url.Values{
		"param_batch": {id.ID},
		"param_start": {strconv.FormatUint(uint64(id.StartLedger), 10)},
		"param_end":   {strconv.FormatUint(uint64(id.EndLedger), 10)},
	}, nil
}

// CheckRepairAttempt pins one operator-reviewed version, not just a batch ID.
// Fetch conflicts too: filtering by status or source would hide other writers.
func (c *Client) CheckRepairAttempt(ctx context.Context, id BatchIdentity, updatedMicros int64, expectedStatus string) error {
	params, err := repairParameters(id)
	if err != nil {
		return err
	}
	if updatedMicros <= 0 || (expectedStatus != "failed" && expectedStatus != "started") {
		return fmt.Errorf("repair requires a pinned failed or stale started attempt")
	}
	query := "SELECT batch_id,source_sha256,start_ledger,end_ledger,ledger_count," +
		"toUnixTimestamp64Micro(updated_at),status,toUInt8(" + repairEligible + ") FROM " +
		quoted(c.database) + "._ingestion_batches FINAL WHERE batch_id={batch:UUID} OR " +
		"(start_ledger <= {end:UInt32} AND end_ledger >= {start:UInt32}) LIMIT 2" + repairRead
	body, err := c.execute(ctx, query, params, nil)
	if err != nil {
		return fmt.Errorf("read repair attempt: %w", err)
	}
	want := fmt.Sprintf("%s\t%s\t%d\t%d\t%d\t%d\t%s\t1\n", id.ID, id.SourceSHA256,
		id.StartLedger, id.EndLedger, id.EndLedger-id.StartLedger+1, updatedMicros, expectedStatus)
	if string(body) != want {
		return fmt.Errorf("repair attempt missing, changed, overlapping or ineligible")
	}
	return nil
}

// VerifyRepairEmpty also rejects survivors under a different UUID. The caller
// must retain exclusive admission through verification and publication.
func (c *Client) VerifyRepairEmpty(ctx context.Context, id BatchIdentity) error {
	return c.verifyRepairSpace(ctx, id, true)
}

func (c *Client) VerifyRepairIndexesEmpty(ctx context.Context, id BatchIdentity) error {
	return c.verifyRepairSpace(ctx, id, false)
}

func (c *Client) verifyRepairSpace(ctx context.Context, id BatchIdentity, checkData bool) error {
	params, err := repairParameters(id)
	if err != nil {
		return err
	}
	check := func(table, filter string) error {
		query := "SELECT count() FROM (SELECT 1 FROM " + quoted(c.database) + "." + quoted(table) +
			" PREWHERE " + filter + " LIMIT 1)" + repairRead
		body, err := c.execute(ctx, query, params, nil)
		if err != nil {
			return fmt.Errorf("inspect repair range in %s: %w", table, err)
		}
		if string(body) == "1\n" {
			return fmt.Errorf("%s: %w", table, ErrRepairNonEmpty)
		}
		if string(body) != "0\n" {
			return fmt.Errorf("repair range not proven empty in %s", table)
		}
		return nil
	}
	for _, dataset := range schema.Datasets() {
		if !checkData {
			break
		}
		if c.virtualLedgerTransactions && dataset.Name == "ledger_transactions" {
			continue // The view reads the physical history_transactions table.
		}
		if err := check(dataset.Name, batchLedgerPredicate(dataset)); err != nil {
			return err
		}
	}
	if c.holderIndexEnabled {
		for _, stage := range []string{"_asset_holder_stage", "_asset_pool_stage"} {
			if err := check(stage, "batch_id={batch:UUID} OR tupleElement(state,1) BETWEEN {start:UInt32} AND {end:UInt32}"); err != nil {
				return err
			}
		}
		return check("_asset_holder_index_batches", "batch_id={batch:UUID} OR (start_ledger <= {end:UInt32} AND end_ledger >= {start:UInt32})")
	}
	return nil
}
