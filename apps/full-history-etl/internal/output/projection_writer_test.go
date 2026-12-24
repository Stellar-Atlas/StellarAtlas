package output

import (
	"bytes"
	"crypto/sha256"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestProjectionWriterModes(t *testing.T) {
	data := []byte("PAR1bodyfooterPAR1")
	want := sha256.Sum256(data)
	for _, tc := range []struct {
		name                     string
		digestOnly, digestWrites bool
	}{
		{"default", false, false},
		{"materializer", false, true},
		{"digest-only", true, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "test.parquet")
			budget := &byteBudget{max: int64(len(data)), digestOnlyProjections: tc.digestOnly, digestWrites: tc.digestWrites}
			out, file, err := openProjectionWriter(path, budget)
			if err != nil {
				t.Fatal(err)
			}
			if (file == nil) != tc.digestOnly {
				t.Fatalf("unexpected file handle: %v", file)
			}
			for _, part := range [][]byte{data[:4], data[4 : len(data)-4], data[len(data)-4:]} {
				if n, err := out.Write(part); err != nil || n != len(part) {
					t.Fatalf("write returned %d, %v", n, err)
				}
			}
			if budget.used != budget.max {
				t.Fatal("bytes not charged to the shared budget")
			}
			if tc.digestOnly || tc.digestWrites {
				if out.digest == nil || out.written != budget.used || !bytes.Equal(out.digest.Sum(nil), want[:]) {
					t.Fatal("incorrect streamed digest or length")
				}
			} else if out.digest != nil {
				t.Fatal("default should independently hash the completed file")
			}
			if file != nil {
				if err := file.Close(); err != nil {
					t.Fatal(err)
				}
				if got, err := os.ReadFile(path); err != nil || !bytes.Equal(got, data) {
					t.Fatalf("stored output mismatch: %v", err)
				}
			} else if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("projection was not absent: %v", err)
			}
		})
	}
}

func TestDigestOnlyBudgetSharedAndSticky(t *testing.T) {
	b := &byteBudget{digestOnlyProjections: true, max: 8}
	var replay bytes.Buffer
	canonical := &budgetWriter{target: &replay, budget: b}
	if _, err := canonical.Write([]byte("XDR")); err != nil {
		t.Fatal(err)
	}
	w, _, err := openProjectionWriter(filepath.Join(t.TempDir(), "absent", "test.parquet"), b)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := w.Write([]byte("PAR1")); err != nil {
		t.Fatal(err)
	}
	if n, err := w.Write([]byte("xx")); err == nil || n != 0 || w.writeErr == nil {
		t.Fatal("accepted over-budget bytes")
	}
	if n, err := w.Write([]byte("x")); err == nil || n != 0 || b.used != 7 || w.written != 4 || replay.String() != "XDR" {
		t.Fatal("failure lost or output changed after rejected write")
	}
}
