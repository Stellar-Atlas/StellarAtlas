package output

import (
	"strconv"
	"strings"
	"testing"

	"github.com/Stellar-Atlas/StellarAtlas/apps/full-history-etl/internal/model"
)

func TestProjectionStreamedDigestMatchesFinishedMultiGroupFile(t *testing.T) {
	spec := specifications[6]
	directory := t.TempDir()
	streamed, err := OpenProjection(directory, 4<<20, spec)
	if err != nil {
		t.Fatal(err)
	}
	defer streamed.Abort()
	streamedSink := streamed.LedgerEntryChanges.(*Sink[model.LedgerEntryChange])
	if streamedSink.output.digest == nil {
		t.Fatal("projection did not configure a streamed digest")
	}
	original, err := newSink[model.LedgerEntryChange](t.TempDir(), &byteBudget{max: 4 << 20}, spec)
	if err != nil {
		t.Fatal(err)
	}
	defer original.abort()
	for _, sink := range []*Sink[model.LedgerEntryChange]{streamedSink, original} {
		sink.writer.RowGroupSize = 16 << 10
		sink.writer.PageSize = 4 << 10
	}
	for i := 1; i <= 512; i++ {
		row := model.LedgerEntryChange{
			LedgerSequence: 42, ChangeIndex: int64(i), Reason: "operation", HasPostEntry: true,
			LedgerKeyXDR: strconv.Itoa(i), PostEntryXDR: strings.Repeat("entry", 128),
		}
		for _, sink := range []*Sink[model.LedgerEntryChange]{streamedSink, original} {
			if err := sink.Write(row); err != nil {
				t.Fatal(err)
			}
		}
	}
	got, err := streamed.Finish()
	if err != nil {
		t.Fatal(err)
	}
	if err := original.finish(); err != nil {
		t.Fatal(err)
	}
	want, err := original.descriptor()
	if err != nil {
		t.Fatal(err)
	}
	if len(streamedSink.writer.Footer.RowGroups) < 2 {
		t.Fatal("test did not exercise multiple Parquet row groups")
	}
	digest, size, err := hashFile(streamedSink.path)
	if err != nil || len(got) != 1 || got[0] != want ||
		got[0].SHA256 != digest || got[0].ByteCount != size || got[0].RecordCount != 512 {
		t.Fatalf("streamed descriptor = %+v, original = %+v, actual digest/size = %s/%d: %v", got, want, digest, size, err)
	}
}
