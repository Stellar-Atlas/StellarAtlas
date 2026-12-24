package output

import (
	"crypto/sha256"
	"fmt"
	"hash"
	"io"
	"os"
	"sync"
)

type byteBudget struct {
	mu                    sync.Mutex
	max                   int64
	used                  int64
	digestWrites          bool
	digestOnlyProjections bool
}

type budgetWriter struct {
	target   io.Writer
	budget   *byteBudget
	digest   hash.Hash
	written  int64
	writeErr error
}

// Only the projection destination changes. The canonical encoder always
// receives a file, and shares this same byte budget with all projections.
func openProjectionWriter(path string, budget *byteBudget) (*budgetWriter, *os.File, error) {
	out := &budgetWriter{budget: budget}
	if budget.digestOnlyProjections || budget.digestWrites {
		out.digest = sha256.New()
	}
	if budget.digestOnlyProjections {
		out.target = io.Discard
		return out, nil, nil
	}
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, nil, err
	}
	out.target = file
	return out, file, nil
}

func (w *budgetWriter) Write(data []byte) (int, error) {
	w.budget.mu.Lock()
	defer w.budget.mu.Unlock()
	// A rejected header or footer must never yield a partial descriptor,
	// even if the encoder does not propagate an individual Write error.
	if w.writeErr != nil {
		return 0, w.writeErr
	}
	if int64(len(data)) > w.budget.max-w.budget.used {
		w.writeErr = fmt.Errorf("aggregate parquet output exceeds byte limit %d", w.budget.max)
		return 0, w.writeErr
	}
	n, err := w.target.Write(data)
	w.budget.used += int64(n)
	if err == nil && n != len(data) {
		err = io.ErrShortWrite
	}
	w.writeErr = err
	if w.digest != nil {
		_, _ = w.digest.Write(data[:n])
		w.written += int64(n)
	}
	return n, err
}
