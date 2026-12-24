package catalog

import (
	"context"
	"fmt"
	"regexp"

	"github.com/jackc/pgx/v5"
	"github.com/stellar/go-stellar-sdk/network"
)

// CurrentOutage is an explicit, finite exception to tip selection, never to
// write admission. Each bounded lookup fits one BatchAdmissionFor page.
type CurrentOutage struct {
	Start, End uint32
}

const OutagePageSize = 128

func (r CurrentOutage) Valid(minimum uint32) bool {
	return r.Start >= max(2, minimum) && r.End >= r.Start && r.End-r.Start >= 63
}

var outageDigest = regexp.MustCompile("^[0-9a-f]{64}$")

func (r CurrentOutage) ValidateBatches(cursor uint32, rows []Batch) error {
	if !r.Valid(0) || cursor < r.Start || cursor > r.End || len(rows) > OutagePageSize {
		return fmt.Errorf("outage scope or catalog limit exceeded")
	}
	seen := make(map[string]bool)
	var previous uint32
	for _, b := range rows {
		if b.ID == "" || seen[b.ID] || b.StartLedger <= previous || b.StartLedger < cursor ||
			b.EndLedger > r.End || b.EndLedger < b.StartLedger ||
			b.LedgerCount < 64 || b.LedgerCount > 128 || b.EndLedger-b.StartLedger+1 != b.LedgerCount ||
			b.StorageKey == "" || !outageDigest.MatchString(b.SourceSHA256) {
			return fmt.Errorf("invalid, missing, overlapping or oversized outage source")
		}
		previous = b.EndLedger
		seen[b.ID] = true
	}
	return nil
}

// Unlike LoadRecent, lookup is tied to the fixed network and range, not the
// age of the catalog tail. A missing dataset must not disappear in a JOIN.
func LoadOutage(ctx context.Context, databaseURL, passphrase string, r CurrentOutage, cursor uint32) ([]Batch, error) {
	if databaseURL == "" || passphrase == "" || !r.Valid(0) || cursor < r.Start || cursor > r.End {
		return nil, fmt.Errorf("invalid outage catalog configuration")
	}
	conn, err := pgx.Connect(ctx, databaseURL)
	if err != nil {
		return nil, err
	}
	defer conn.Close(ctx)
	id := network.ID(passphrase)
	rows, err := conn.Query(ctx, `
WITH selected AS MATERIALIZED (
 SELECT id, start_ledger, end_ledger, ledger_count
 FROM full_history_ledger_close_meta_batch
 WHERE network_passphrase_hash=$1 AND end_ledger BETWEEN $2 AND $3
 ORDER BY end_ledger LIMIT $4
)
SELECT b.id::text,b.start_ledger,b.end_ledger,b.ledger_count,
       coalesce(d.storage_key,''),coalesce(encode(d.output_sha256,'hex'),'')
FROM selected b LEFT JOIN full_history_ledger_close_meta_dataset d
 ON d.batch_id=b.id AND d.network_passphrase_hash=$1 AND d.dataset='ledger-close-meta'
ORDER BY b.end_ledger LIMIT $4`, id[:], cursor, r.End, OutagePageSize)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var found []Batch
	for rows.Next() {
		var b Batch
		if err := rows.Scan(&b.ID, &b.StartLedger, &b.EndLedger, &b.LedgerCount, &b.StorageKey, &b.SourceSHA256); err != nil {
			return nil, err
		}
		found = append(found, b)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return found, nil
}
