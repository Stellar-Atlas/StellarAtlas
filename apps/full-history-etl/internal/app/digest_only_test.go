package app

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func TestDigestOnlyProjectionPublication(t *testing.T) {
	for _, compact := range []bool{false, true} {
		t.Run(fmt.Sprintf("compact-%t", compact), func(t *testing.T) {
			ctx := context.Background()
			root := t.TempDir()
			hot := fixtureConfig(root, filepath.Join(root, "range"))
			hot.CompactLedgerEntryChanges = compact
			want, err := Run(ctx, hot)
			if err != nil {
				t.Fatal(err)
			}
			// Separate roots, same relative storage keys. Exercise the guarded
			// publication copy path's staging layout without host capacity checks.
			coldRoot := t.TempDir()
			cold := fixtureConfig(coldRoot, filepath.Join(coldRoot, "range"))
			cold.PublicationStagingRoot = t.TempDir()
			cold.CompactLedgerEntryChanges = compact
			cold.DigestOnlyProjections = true
			got, err := Run(ctx, cold)
			if err != nil {
				t.Fatal(err)
			}
			if len(got.Outputs) != 10 || !reflect.DeepEqual(got.Outputs, want.Outputs) {
				t.Fatalf("changed original descriptors: got %+v, want %+v", got.Outputs, want.Outputs)
			}
			readManifest := func(root string, receipt ProcessingReceipt) Manifest {
				t.Helper()
				path := checkedStoragePath(t, root, receipt.ManifestStorageKey)
				raw, err := os.ReadFile(path)
				if err != nil || digestPath(t, path) != receipt.ManifestSHA256 {
					t.Fatalf("manifest missing or mismatched: %v", err)
				}
				m, err := decodeManifest(raw)
				if err != nil {
					t.Fatal(err)
				}
				m.CreatedAt = ""
				return m
			}
			if !reflect.DeepEqual(readManifest(coldRoot, got), readManifest(root, want)) {
				t.Fatal("manifest changed beyond creation time")
			}
			canonical := checkedStoragePath(t, coldRoot, got.Outputs[0].StorageKey)
			if digestPath(t, canonical) != want.Outputs[0].SHA256 {
				t.Fatal("lossless replay changed")
			}
			for _, enabled := range []bool{true, false} {
				cold.DigestOnlyProjections = enabled
				reused, err := Run(ctx, cold)
				if err != nil || !reflect.DeepEqual(got, reused) {
					t.Fatalf("retry (digest-only=%t): %v, got %+v", enabled, err, reused)
				}
				files, err := os.ReadDir(cold.OutputPath)
				if err != nil || len(files) != 2 || files[0].Name() != "ledger-close-meta.xdr.zst" || files[1].Name() != manifestFilename {
					t.Fatalf("expected only canonical and manifest: %v %v", files, err)
				}
			}
			cold.DigestOnlyProjections = true
			if err := os.WriteFile(canonical, []byte("invalid"), 0600); err != nil {
				t.Fatal(err)
			}
			if _, err := Run(ctx, cold); err == nil {
				t.Fatal("accepted damaged canonical replay")
			}
			if err := os.Remove(canonical); err != nil {
				t.Fatal(err)
			}
			if _, err := Run(ctx, cold); err == nil {
				t.Fatal("accepted missing canonical replay")
			}
		})
	}
}
