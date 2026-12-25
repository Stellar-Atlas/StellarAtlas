package clickhouse

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
)

var repairFixture = BatchIdentity{
	ID: "29cf59e5-0665-4875-b37d-4b7b05bd85f2", SourceSHA256: strings.Repeat("f", 64),
	StartLedger: 100, EndLedger: 163,
}

func repairGateClient(t *testing.T, reply func(query string) string) *Client {
	t.Helper()
	transport := endpointTestTransport(func(r *http.Request) (*http.Response, error) {
		p := r.URL.Query()
		q := p.Get("query")
		if p.Get("param_batch") != repairFixture.ID || p.Get("param_start") != "100" || p.Get("param_end") != "163" ||
			!strings.HasPrefix(q, "SELECT ") || !strings.Contains(q, "max_threads=1,max_execution_time=30,max_memory_usage=200000000") ||
			!strings.Contains(q, "use_query_cache=0") {
			t.Fatalf("unexpected repair read: %s", q)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(reply(q)))}, nil
	})
	client, err := New(Config{Database: "repair_test", Endpoint: "http://warehouse.invalid",
		HTTPClient: &http.Client{Transport: transport}, HolderIndexEnabled: true, VirtualLedgerTransactions: true})
	if err != nil {
		t.Fatal(err)
	}
	return client
}

func TestRepairGatePinsUniqueEligibleAttempt(t *testing.T) {
	line := repairFixture.ID + "\t" + repairFixture.SourceSHA256 + "\t100\t163\t64\t1234567890123456\tfailed\t1\n"
	for _, tc := range []struct {
		name, response, status string
		ok                     bool
	}{
		{"immediate failure", line, "failed", true},
		{"stale start", strings.Replace(line, "failed", "started", 1), "started", true},
		{"previous repair", strings.Replace(line, "\t1\n", "\t0\n", 1), "failed", false},
		{"fresh start", strings.Replace(line, "failed\t1", "started\t0", 1), "started", false},
		{"missing", "", "failed", false},
		{"overlap", line + line, "failed", false},
		{"wrong version", strings.Replace(line, "3456", "3457", 1), "failed", false},
		{"wrong source", strings.Replace(line, repairFixture.SourceSHA256, strings.Repeat("a", 64), 1), "failed", false},
		{"wrong count", strings.Replace(line, "\t64\t", "\t63\t", 1), "failed", false},
		{"complete", strings.Replace(line, "failed", "complete", 1), "complete", false},
		{"transitioned", line, "started", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := repairGateClient(t, func(q string) string {
				for _, required := range []string{"_ingestion_batches FINAL", "toUnixTimestamp64Micro(updated_at)",
					"status='failed' OR (status='started' AND updated_at <= now64(6,'UTC') - INTERVAL 24 HOUR)",
					"NOT startsWith(error,'" + HistoryRepairMarker + "')",
					"batch_id={batch:UUID} OR (start_ledger <= {end:UInt32} AND end_ledger >= {start:UInt32}) LIMIT 2"} {
					if !strings.Contains(q, required) {
						t.Fatal("missing predicate", required)
					}
				}
				return tc.response
			})
			if err := c.CheckRepairAttempt(context.Background(), repairFixture, 1234567890123456, tc.status); (err == nil) != tc.ok {
				t.Fatalf("unexpected result: %v", err)
			}
		})
	}
}

func TestRepairGateInspectsPhysicalRangesAndIndex(t *testing.T) {
	for _, blocked := range []string{"", "history_transactions", "trustlines", "_asset_holder_stage", "_asset_pool_stage", "_asset_holder_index_batches"} {
		t.Run("survivor_"+blocked, func(t *testing.T) {
			calls := 0
			c := repairGateClient(t, func(q string) string {
				calls++
				if strings.Contains(q, "ledger_transactions") || !strings.Contains(q, "LIMIT 1)") {
					t.Fatal("unexpected table or unbounded scan", q)
				}
				if !strings.Contains(q, "_asset_") && (strings.Contains(q, "batch_id") || !strings.Contains(q, "PREWHERE _ledger_sequence BETWEEN")) {
					t.Fatal("must inspect ledger range for all UUIDs", q)
				}
				if blocked != "" && strings.Contains(q, blocked) {
					return "1\n"
				}
				return "0\n"
			})
			err := c.VerifyRepairEmpty(context.Background(), repairFixture)
			if blocked == "" && (err != nil || calls != 22) {
				t.Fatalf("wanted 19 physical + 3 auxiliary reads, got %d: %v", calls, err)
			}
			if blocked != "" && (!errors.Is(err, ErrRepairNonEmpty) || !strings.Contains(err.Error(), blocked)) {
				t.Fatalf("expected block on %s, got %v", blocked, err)
			}
		})
	}
}

func TestRepairGateDoesNotTreatAmbiguousReadAsEmpty(t *testing.T) {
	for _, reply := range []string{"", "0\nCode: timeout\n", "1\nCode: timeout\n", "1", "2\n"} {
		c := repairGateClient(t, func(string) string { return reply })
		if err := c.VerifyRepairEmpty(context.Background(), repairFixture); err == nil || errors.Is(err, ErrRepairNonEmpty) {
			t.Fatalf("mistook ambiguous reply %q for a conclusive read: %v", reply, err)
		}
	}
}

func TestAutomaticRepairPageExcludesPriorRepairsAndHealthyWork(t *testing.T) {
	line := "100:" + repairFixture.ID + ":failed:1234567890123456:" + repairFixture.SourceSHA256
	reply := line + "\n"
	page := 0
	transport := endpointTestTransport(func(r *http.Request) (*http.Response, error) {
		sql := r.URL.Query().Get("query")
		for _, filter := range []string{"SELECT concat(toString(start_ledger),':',toString(batch_id)", "_ingestion_batches FINAL",
			"status='failed' OR (status='started' AND updated_at <= now64(6,'UTC') - INTERVAL 24 HOUR)",
			"NOT startsWith(error,'" + HistoryRepairMarker + "')", "ORDER BY start_ledger,batch_id LIMIT 256"} {
			if !strings.Contains(sql, filter) {
				t.Fatalf("missing %s", filter)
			}
		}
		if page == 1 {
			if !strings.Contains(sql, "(start_ledger,batch_id) > ({after_start:UInt32},{after_batch:UUID})") ||
				r.URL.Query().Get("param_after_start") != "100" || r.URL.Query().Get("param_after_batch") != repairFixture.ID {
				t.Fatal("missing typed cursor")
			}
		} else if strings.Contains(sql, "after_start") {
			t.Fatal("unexpected cursor")
		}
		page++
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(reply))}, nil
	})
	client, err := New(Config{Database: "test", Endpoint: "http://warehouse.invalid", HTTPClient: &http.Client{Transport: transport}})
	if err != nil {
		t.Fatal(err)
	}
	rows, err := client.RepairCandidates(t.Context(), "")
	if err != nil || len(rows) != 1 || rows[0] != line {
		t.Fatalf("unexpected page: %v %v", rows, err)
	}
	reply = ""
	if tail, err := client.RepairCandidates(t.Context(), rows[0]); err != nil || len(tail) != 0 {
		t.Fatalf("unexpected tail: %v %v", tail, err)
	}
	for _, bad := range []string{"4294967296" + line, "1" + line + ":", strings.Replace(line, "failed", "complete", 1), "not-a-cursor"} {
		if _, err := client.RepairCandidates(t.Context(), bad); err == nil || page != 2 {
			t.Fatal("unsafe cursor")
		}
	}
	for _, bad := range []string{line, "bad\n", strings.Repeat(line+"\n", 257)} {
		reply = bad
		if _, err := client.RepairCandidates(t.Context(), ""); err == nil {
			t.Fatal("accepted malformed page")
		}
	}
}
