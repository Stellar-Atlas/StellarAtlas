package main

import (
	"path/filepath"
	"testing"

	"github.com/stellar/stellar-etl/v2/stellaratlas-hubble/internal/clickhouse"
)

func TestCurrentOutageRequiresExplicitGuardedScope(t *testing.T) {
	for _, raw := range []string{"", "00100:163", "100:163 ", "99:163", "100:162", "163:100", "100:4294967296"} {
		t.Setenv(currentOutageEnv, raw)
		if _, err := loadCurrentOutage("/run/test/ready", 100); err == nil {
			t.Fatalf("accepted %q", raw)
		}
	}
	t.Setenv(currentOutageEnv, "100:10000")
	if _, err := loadCurrentOutage("", 100); err == nil {
		t.Fatal("unguarded range accepted")
	}
	if r, err := loadCurrentOutage("/run/test/ready", 100); err != nil || r.Start != 100 || r.End != 10000 {
		t.Fatalf("explicit paged range rejected: %v %v", r, err)
	}
}

func TestCurrentWriteBudgetIsScopedToReservedCurrentPublisher(t *testing.T) {
	root := t.TempDir()
	policy := &clickhouse.HistoricalStoragePolicy{
		BulkRoot: root, SourceMinimumFreeBytes: 50_000_000_000, SourceMinimumFreeBasisPoints: 0,
		SourceCycleOutputBytes: 8 << 30, CurrentWarehouseMarginBytes: 64 << 30,
		UnreservedGrowthPerHistorySlotBytes: 1, ClickHouseMetadataInode: 1,
		ClickHouseMetadataPath: filepath.Join(root, "meta"),
		ClickHouseReportedPath: filepath.Join(root, "warehouse"),
	}
	t.Setenv(currentWriteBudgetEnv, "34359738368")
	t.Setenv(currentWriteMinimumEnv, "100")
	if got, minimum, err := loadCurrentWriteBudget(true, policy); got != 32<<30 || minimum != 100 || err != nil {
		t.Fatalf("guarded config rejected: %d, %v", got, err)
	}
	for _, tc := range []struct {
		reserved bool
		minimum  string
		policy   *clickhouse.HistoricalStoragePolicy
	}{{false, "100", policy}, {true, "0", policy}, {true, "100", nil}} {
		t.Setenv(currentWriteMinimumEnv, tc.minimum)
		if got, _, err := loadCurrentWriteBudget(tc.reserved, tc.policy); got != 0 || err == nil {
			t.Fatalf("unsafe config accepted: %+v: %d, %v", tc, got, err)
		}
	}
	t.Setenv(currentWriteBudgetEnv, "34359738369")
	if _, _, err := loadCurrentWriteBudget(true, policy); err == nil {
		t.Fatal("accepted payload budget above 32 GiB")
	}
}
