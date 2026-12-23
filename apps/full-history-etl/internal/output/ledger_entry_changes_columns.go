package output

import (
	"fmt"

	"github.com/Stellar-Atlas/StellarAtlas/apps/full-history-etl/internal/model"
	"github.com/xitongsys/parquet-go/common"
	"github.com/xitongsys/parquet-go/layout"
	"github.com/xitongsys/parquet-go/parquet"
	"github.com/xitongsys/parquet-go/schema"
)

var legacyChangeColumnNames = [...]string{
	"LedgerSequence", "TransactionIndex", "ChangeIndex", "TransactionHash", "Reason",
	"OperationIndex", "HasOperationIndex", "UpgradeIndex", "HasUpgradeIndex",
	"EntryType", "EntryTypeString", "ChangeType", "ChangeTypeString", "LedgerKeySHA256",
	"LedgerKeyXDR", "HasPreEntry", "PreEntryXDR", "HasPostEntry", "PostEntryXDR",
}

// Materialize exactly the required flat columns without a reflection/path
// traversal for each row. The original writer still owns every page, codec,
// row-group boundary and footer. Fail closed if its input schema changes.
func marshalLegacyLedgerChanges(rows []interface{}, sh *schema.SchemaHandler) (*map[string]*layout.Table, error) {
	const columns = len(legacyChangeColumnNames)
	if len(sh.SchemaElements) != columns+1 || sh.SchemaElements[0].GetNumChildren() != int32(columns) {
		return nil, fmt.Errorf("unexpected legacy ledger change Parquet schema")
	}
	tables := make(map[string]*layout.Table, columns)
	var ordered [columns]*layout.Table
	for i, name := range legacyChangeColumnNames {
		idx := i + 1
		element := sh.SchemaElements[idx]
		if element.GetName() != name || element.GetNumChildren() != 0 ||
			element.GetRepetitionType() != parquet.FieldRepetitionType_REQUIRED {
			return nil, fmt.Errorf("unexpected legacy ledger change Parquet column %s", name)
		}
		key := sh.IndexMap[int32(idx)]
		table := &layout.Table{
			Path: common.StrToPath(key), Schema: element, Info: sh.Infos[idx],
			RepetitionType:   parquet.FieldRepetitionType_REQUIRED,
			Values:           make([]interface{}, len(rows)),
			DefinitionLevels: make([]int32, len(rows)), RepetitionLevels: make([]int32, len(rows)),
		}
		tables[key], ordered[i] = table, table
	}
	for i, row := range rows {
		change, ok := row.(model.LedgerEntryChange)
		if !ok {
			return nil, fmt.Errorf("unexpected legacy ledger change Parquet row type %T", row)
		}
		values := [...]interface{}{
			change.LedgerSequence, change.TransactionIndex, change.ChangeIndex, change.TransactionHash, change.Reason,
			change.OperationIndex, change.HasOperationIndex, change.UpgradeIndex, change.HasUpgradeIndex,
			change.EntryType, change.EntryTypeString, change.ChangeType, change.ChangeTypeString, change.LedgerKeySHA256,
			change.LedgerKeyXDR, change.HasPreEntry, change.PreEntryXDR, change.HasPostEntry, change.PostEntryXDR,
		}
		for j, value := range values {
			ordered[j].Values[i] = value
		}
	}
	return &tables, nil
}
