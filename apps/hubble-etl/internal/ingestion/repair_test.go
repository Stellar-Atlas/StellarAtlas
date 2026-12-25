package ingestion

import (
	"context"
	"errors"
	"io"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/Stellar-Atlas/StellarAtlas/apps/full-history-etl/pkg/lcmbatch"
	"github.com/stellar/go-stellar-sdk/network"
	"github.com/stellar/stellar-etl/v2/stellaratlas-hubble/internal/clickhouse"
)

type repairReadOnly struct {
	t     *testing.T
	reads int
}

func (r *repairReadOnly) RoundTrip(req *http.Request) (*http.Response, error) {
	if !strings.HasPrefix(req.URL.Query().Get("query"), "SELECT count() AS rows") {
		r.t.Fatal("unexpected write or unbounded request before repair approval")
	}
	r.reads++
	out := `{"rows":"0","distinct_rows":"0","min_row":"0","max_row":"0","wrong_source":"0"}`
	return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(out))}, nil
}

func TestRepairPreviewAndLastMomentRefusalNeverWrite(t *testing.T) {
	transport := &repairReadOnly{t: t}
	client, err := clickhouse.New(clickhouse.Config{Database: "repair_test", Endpoint: "http://warehouse.invalid",
		HTTPClient: &http.Client{Transport: transport}})
	if err != nil {
		t.Fatal(err)
	}
	req := Request{
		Path:          filepath.Join("..", "..", "..", "full-history-etl", "internal", "testdata", "FCD285FF--53312000.xdr.zstd"),
		ExpectedStart: 53_312_000, MaximumEnd: 53_312_000, NetworkPassphrase: network.PublicNetworkPassphrase,
		BatchID:      "22222222-2222-4222-8222-222222222222",
		SourceSHA256: "5c6e4746eb4e7a6e1fdca74e64639bbb5981f8caf8634c5a33bd007c942b178d",
		DecodeLimits: lcmbatch.Limits{MaxCompressedBytes: 1 << 20, MaxUncompressedBytes: 64 << 20, MaxDecodedMemoryBytes: 64 << 20, MaxLedgers: 1},
		WriterLimits: clickhouse.WriterLimits{MaximumRows: 250000, MaximumBytes: 256 << 20,
			RecoveryNamespace: "history-v1-1234567890123456", RecoveryIngestedAt: time.UnixMicro(1234567890123456)},
		CheckOnly: true,
	}
	if _, err := File(t.Context(), client, req); err == nil || transport.reads != 0 {
		t.Fatal("check without gate was admitted")
	}
	var gated bool
	req.RepairGate = func(context.Context) error { gated = true; return nil }
	got, err := File(t.Context(), client, req)
	if err != nil || !got.Skipped || got.RowCount == 0 || !gated || transport.reads != 20 {
		t.Fatalf("dry run got %+v, reads %d, gate %v: %v", got, transport.reads, gated, err)
	}
	changed := errors.New("attempt changed")
	req.CheckOnly = false
	req.RepairGate = func(context.Context) error { return changed }
	if _, err := File(t.Context(), client, req); !errors.Is(err, changed) {
		t.Fatalf("apply ignored final gate: %v", err)
	}
}
