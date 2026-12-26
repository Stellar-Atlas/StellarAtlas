package clickhouse

import (
	"context"
	"fmt"
	"strconv"
	"strings"

	"github.com/stellar/stellar-etl/v2/stellaratlas-hubble/internal/schema"
)

// A previously written prefix is only reusable up to a whole-ledger boundary.
// Each table flushes independently. Never infer its boundary from history_ledgers.
func prefixLength(body []byte, id BatchIdentity, expected map[uint32]uint64) (uint64, error) {
	if len(body) == 0 {
		return 0, nil
	}
	lines, ok := strings.CutSuffix(string(body), "\n")
	if !ok {
		return 0, fmt.Errorf("incomplete prefix result")
	}
	cursor := id.StartLedger
	var next uint64
	for _, line := range strings.Split(lines, "\n") {
		parts := strings.Split(line, "\t")
		if len(parts) != 6 {
			return 0, fmt.Errorf("invalid prefix metadata")
		}
		seq, err := strconv.ParseUint(parts[0], 10, 32)
		if err != nil {
			return 0, fmt.Errorf("invalid prefix ledger")
		}
		var cols [5]uint64
		for i, s := range parts[1:] {
			v, err := strconv.ParseUint(s, 10, 64)
			if err != nil {
				return 0, fmt.Errorf("invalid prefix number")
			}
			cols[i] = v
		}
		n, distinct, first, last, bad := cols[0], cols[1], cols[2], cols[3], cols[4]
		if seq < uint64(cursor) || seq > uint64(id.EndLedger) || bad != 0 || n == 0 || n != distinct || first != next || n > ^uint64(0)-next || last != next+n-1 {
			return 0, fmt.Errorf("foreign source, duplicate or discontinuous row numbers")
		}
		for uint64(cursor) < seq {
			if expected[cursor] != 0 {
				return 0, fmt.Errorf("interior gap at ledger %d", cursor)
			}
			cursor++
		}
		if expected[cursor] != n {
			return 0, fmt.Errorf("incomplete ledger or changed projection at %d", cursor)
		}
		next += n
		cursor++
	}
	return next, nil
}

// PreparePrefixResume only runs under the publisher's exclusive repair claim,
// after a complete no-write projection of the digest-matched retained source.
func (w *BatchWriter) PreparePrefixResume(ctx context.Context, expected map[string]map[uint32]uint64) error {
	if w.limits.RecoveryNamespace == "" || len(w.tables) != 0 || w.resumeRows != nil {
		return fmt.Errorf("prefix recovery requires an unused recovery writer")
	}
	params, err := repairParameters(w.identity)
	if err != nil {
		return err
	}
	params.Set("param_digest", w.identity.SourceSHA256)
	reuse := make(map[string]uint64)
	for _, d := range schema.Datasets() {
		if w.VirtualLedgerTransactions() && d.Name == "ledger_transactions" {
			continue
		}
		query := "SELECT _ledger_sequence,count(),uniqExact(_row_number),min(_row_number),max(_row_number)," +
			"countIf(_batch_id!={batch:UUID} OR _source_sha256!={digest:String}) FROM " +
			quoted(w.client.database) + "." + quoted(d.Name) +
			" PREWHERE _ledger_sequence BETWEEN {start:UInt32} AND {end:UInt32}" +
			" GROUP BY _ledger_sequence ORDER BY _ledger_sequence" + repairRead
		body, err := w.client.execute(ctx, query, params, nil)
		if err != nil {
			return fmt.Errorf("inspect prefix in %s: %w", d.Name, err)
		}
		n, err := prefixLength(body, w.identity, expected[d.Name])
		if err != nil {
			return fmt.Errorf("%s: %w", d.Name, err)
		}
		if n > 0 {
			reuse[d.Name] = n
		}
	}
	if len(reuse) == 0 {
		return fmt.Errorf("no reusable prefix; use ordinary empty repair")
	}
	w.resumeRows = reuse
	return nil
}
