package ingestion

import (
	"context"
	"fmt"

	"github.com/Stellar-Atlas/StellarAtlas/apps/full-history-etl/pkg/lcmbatch"
	"github.com/stellar/go-stellar-sdk/xdr"
	"github.com/stellar/stellar-etl/v2/stellaratlas-hubble/internal/clickhouse"
	"github.com/stellar/stellar-etl/v2/stellaratlas-hubble/internal/projector"
)

// Count the same transforms without opening an INSERT, recording an attempt
// or retaining any payload. A preview cannot certify ClickHouse write success.
type repairCounter struct {
	expected map[string]map[uint32]uint64
	virtual  bool
	rows     uint64
}

func (c *repairCounter) VirtualLedgerTransactions() bool { return c.virtual }
func (c *repairCounter) Emit(ctx context.Context, name string, seq uint32, _ any) error {
	if c.expected != nil {
		if c.expected[name] == nil {
			c.expected[name] = make(map[uint32]uint64)
		}
		c.expected[name][seq]++
	}
	c.rows++
	return ctx.Err()
}

func previewRepair(ctx context.Context, batch *lcmbatch.Batch, r Request, writer *clickhouse.BatchWriter) (Receipt, error) {
	counter := &repairCounter{virtual: writer.VirtualLedgerTransactions()}
	if r.ResumePrefix {
		counter.expected = make(map[string]map[uint32]uint64)
	}
	p, err := projector.New(r.NetworkPassphrase, counter)
	if err != nil {
		return Receipt{}, err
	}
	if err := batch.ForEach(r.DecodeLimits.MaxDecodedMemoryBytes, func(meta xdr.LedgerCloseMeta) error {
		return p.ProcessLedger(ctx, meta)
	}); err != nil {
		return Receipt{}, fmt.Errorf("repair preview: %w", err)
	}
	if r.ResumePrefix {
		if err := writer.PreparePrefixResume(ctx, counter.expected); err != nil {
			return Receipt{}, err
		}
	}
	return Receipt{BatchID: r.BatchID, StartLedger: batch.Start, EndLedger: batch.End, SourceSHA256: r.SourceSHA256,
		LedgerCount: uint32(batch.LedgerCount), RowCount: counter.rows, Skipped: true}, nil
}
