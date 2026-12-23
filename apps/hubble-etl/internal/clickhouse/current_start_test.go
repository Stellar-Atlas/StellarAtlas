package clickhouse

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"testing/iotest"
	"testing/synctest"
	"time"
)

func currentStartFixture() BatchStatus {
	return BatchStatus{BatchID: "4850a01a-af5e-4296-ad75-329eb0739fd9", SourceSHA256: strings.Repeat("a", 64), StartLedger: 1025, EndLedger: 1106, LedgerCount: 82, Status: "started"}
}

func memoryRefusal(req *http.Request) *http.Response {
	resp := budgetTestResponse(req)
	resp.Header = make(http.Header)
	resp.Header.Set("X-ClickHouse-Exception-Code", "241")
	resp.StatusCode = http.StatusInternalServerError
	return resp
}

func TestCurrentStartReconcilesOnce(t *testing.T) {
	for _, tc := range []struct {
		name, response  string
		refuseAgain, ok bool
		writes          int
	}{
		{"empty", "0\n", false, true, 2},
		{"second refusal", "0\n", true, false, 2},
		{"conflicting marker", "1\n", false, false, 1},
		{"ambiguous read", "0\n1\n", false, false, 1},
		{"truncated read", "0", false, false, 1},
		{"unavailable read", "", false, false, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var writes, reads, checks int
				var original string
				started := time.Now()
				s := currentStartFixture()
				client := budgetTestClient(t, func(req *http.Request) (*http.Response, error) {
					p := req.URL.Query()
					query := p.Get("query")
					if strings.HasPrefix(query, "SELECT count()") {
						reads++
						if time.Since(started) < 30*time.Second || !strings.Contains(query, "use_query_cache=0") || p.Get("param_batch") != s.BatchID || p.Get("param_start") != "1025" || p.Get("param_end") != "1106" {
							t.Fatal("missing guarded backoff or identity check")
						}
						if tc.response == "" {
							return nil, io.ErrUnexpectedEOF
						}
						resp := budgetTestResponse(req)
						resp.Body = io.NopCloser(strings.NewReader(tc.response))
						return resp, nil
					}
					if query != budgetTestStatus || p.Get("async_insert") != "0" || p.Get("wait_end_of_query") != "1" {
						t.Fatal("unexpected marker submission")
					}
					writes++
					if checks != writes {
						t.Fatal("missing fresh capacity check")
					}
					body, err := io.ReadAll(req.Body)
					if err != nil {
						t.Fatal(err)
					}
					if writes == 1 {
						original = string(body)
						return memoryRefusal(req), nil
					}
					if writes != 2 || reads != 1 || string(body) != original {
						t.Fatal("unreconciled or changed retry")
					}
					if tc.refuseAgain {
						return memoryRefusal(req), nil
					}
					return budgetTestResponse(req), nil
				})
				ctx := budgetTestContext(t, currentWriteMaxBytes, func(context.Context) error { checks++; return nil })
				err := client.RecordBatch(ctx, s)
				if (err == nil) != tc.ok || writes != tc.writes || reads != 1 || client.currentWriteUncertain.Load() == tc.ok {
					t.Fatalf("writes=%d reads=%d error=%v fence=%v", writes, reads, err, client.currentWriteUncertain.Load())
				}
				b := ctx.Value(currentWriteBudgetKey{}).(*currentWriteBudget)
				if int(b.statusChecks[currentWriteIngestionStatus]) != writes {
					t.Fatal("status debit refunded")
				}
			})
		})
	}
}

func TestCurrentStartRefusesAmbiguity(t *testing.T) {
	for _, name := range []string{"transport", "truncated", "code", "trailer", "duplicate", "status", "complete", "failed", "data", "later marker", "historical"} {
		t.Run(name, func(t *testing.T) {
			s := currentStartFixture()
			writes := 0
			client := budgetTestClient(t, func(req *http.Request) (*http.Response, error) {
				writes++
				if strings.HasPrefix(req.URL.Query().Get("query"), "SELECT") {
					t.Fatal("unexpected reconciliation")
				}
				resp := memoryRefusal(req)
				switch name {
				case "transport":
					return nil, errors.New("ClickHouse server exception 241")
				case "truncated":
					resp.Body = io.NopCloser(iotest.ErrReader(io.ErrUnexpectedEOF))
				case "code":
					resp.Header.Set("X-ClickHouse-Exception-Code", "159")
				case "trailer":
					resp.Trailer = resp.Header.Clone()
				case "duplicate":
					resp.Header.Add("X-ClickHouse-Exception-Code", "241")
				case "status":
					resp.StatusCode = http.StatusOK
				}
				return resp, nil
			})
			ctx := budgetTestContext(t, currentWriteMaxBytes, func(context.Context) error { return nil })
			if name == "historical" {
				ctx = t.Context()
			}
			if name == "later marker" {
				if err := budgetTestAdmitConfirmed(ctx, budgetTestInsert, 1); err != nil {
					t.Fatal(err)
				}
			}
			if name == "complete" || name == "failed" {
				s.Status = name
			}
			var err error
			if name == "data" {
				_, err = client.execute(ctx, budgetTestInsert, nil, []byte("row"))
			} else {
				err = client.RecordBatch(ctx, s)
			}
			if err == nil || writes != 1 || client.currentWriteUncertain.Load() != (name != "historical") {
				t.Fatalf("writes=%d error=%v", writes, err)
			}
		})
	}
}

func TestCurrentStartDiskProbeRefusal(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var checks, writes, reads int
		client := budgetTestClient(t, func(req *http.Request) (*http.Response, error) {
			query := req.URL.Query().Get("query")
			switch {
			case strings.Contains(query, "system.disks"):
				return memoryRefusal(req), nil
			case strings.HasPrefix(query, "SELECT count()"):
				reads++
				resp := budgetTestResponse(req)
				resp.Body = io.NopCloser(strings.NewReader("0\n"))
				return resp, nil
			default:
				writes++
				return budgetTestResponse(req), nil
			}
		})
		ctx := budgetTestContext(t, currentWriteMaxBytes, func(ctx context.Context) error {
			checks++
			if checks == 1 {
				_, err := client.execute(ctx, "SELECT path FROM system.disks", nil, nil)
				return err
			}
			return nil
		})
		if err := client.RecordBatch(ctx, currentStartFixture()); err != nil || writes != 1 || checks != 2 || reads != 1 {
			t.Fatalf("checks=%d writes=%d reads=%d err=%v", checks, writes, reads, err)
		}
	})
}

func TestCurrentStartStillRequiresCapacityAndLiveContext(t *testing.T) {
	for _, name := range []string{"cancelled", "capacity"} {
		t.Run(name, func(t *testing.T) {
			synctest.Test(t, func(t *testing.T) {
				var writes, checks int
				stop := errors.New("capacity refused")
				ctx := budgetTestContext(t, currentWriteMaxBytes, func(context.Context) error {
					checks++
					if checks > 1 {
						return stop
					}
					return nil
				})
				ctx, cancel := context.WithCancel(ctx)
				defer cancel()
				client := budgetTestClient(t, func(req *http.Request) (*http.Response, error) {
					if strings.HasPrefix(req.URL.Query().Get("query"), "SELECT") {
						if name == "cancelled" {
							t.Fatal("read after cancellation")
						}
						resp := budgetTestResponse(req)
						resp.Body = io.NopCloser(strings.NewReader("0\n"))
						return resp, nil
					}
					writes++
					if name == "cancelled" {
						cancel()
					}
					return memoryRefusal(req), nil
				})
				err := client.RecordBatch(ctx, currentStartFixture())
				if err == nil || writes != 1 || (name == "capacity" && !errors.Is(err, stop)) ||
					client.currentWriteUncertain.Load() != (name == "cancelled") {
					t.Fatalf("writes=%d checks=%d err=%v", writes, checks, err)
				}
			})
		})
	}
}
