package clickhouse

import (
	"strings"
	"testing"
	"time"
)

func TestResumeOnlyProvenWholeLedgers(t *testing.T) {
	expected := map[uint32]uint64{100: 2, 102: 1, 104: 3}
	line := "100\t2\t2\t0\t1\t0\n"
	for _, bad := range []string{
		"100\t1\t1\t0\t0\t0\n",
		"100\t2\t1\t0\t1\t0\n",
		"100\t2\t2\t0\t1\t1\n",
		line + "104\t3\t3\t2\t4\t0\n",
		line + "102\t1\t1\t3\t3\t0\n",
		strings.TrimSpace(line),
	} {
		if _, err := prefixLength([]byte(bad), repairFixture, expected); err == nil {
			t.Fatal("invalid prefix admitted")
		}
	}
	c := repairGateClient(t, func(q string) string {
		if strings.Contains(q, "`history_ledgers`") {
			return "100\t1\t1\t0\t0\t0\n"
		}
		return ""
	})
	c.holderIndexEnabled = false
	w, err := NewBatchWriter(c, repairFixture, WriterLimits{MaximumRows: 100, MaximumBytes: 1048576, RecoveryNamespace: "repair", RecoveryIngestedAt: time.Now()})
	if err != nil {
		t.Fatal(err)
	}
	if err := w.PreparePrefixResume(t.Context(), map[string]map[uint32]uint64{"history_ledgers": {100: 1, 101: 1}}); err != nil {
		t.Fatal(err)
	}
	for _, ledger := range []uint32{100, 101} {
		if err := w.Emit(t.Context(), "history_ledgers", ledger, map[string]uint32{"sequence": ledger}); err != nil {
			t.Fatal(err)
		}
	}
	b := w.tables["history_ledgers"]
	if b.bufferRows != 1 || w.TotalRows() != 2 || !strings.Contains(b.body.String(), `"_row_number":1`) || strings.Contains(b.body.String(), `"sequence":100`) {
		t.Fatal("wrong rows queued for replay")
	}
}
