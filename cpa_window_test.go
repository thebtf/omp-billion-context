package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
)

var cpaTestNow = time.Date(2026, 11, 30, 12, 30, 0, 0, time.UTC)

func cpaTestStoreAt(t *testing.T, dir string, now time.Time) *cpaWindowStore {
	t.Helper()
	store := &cpaWindowStore{dir: dir, now: func() time.Time { return now }}
	t.Cleanup(store.close)
	return store
}

func cpaTestStore(t *testing.T, dir string) *cpaWindowStore {
	t.Helper()
	return cpaTestStoreAt(t, dir, cpaTestNow)
}

func cpaTestKey(seed string) string {
	const digits = "0123456789abcdef"
	out := make([]byte, 64)
	for i := range out {
		out[i] = digits[(int(seed[i%len(seed)])+i)%16]
	}
	return string(out)
}

func cpaTestEvent(key string, at time.Time, hit, miss int64) cpaUsageEvent {
	return cpaUsageEvent{Key: key, At: at, Hit: &hit, Miss: &miss}
}

func cpaRead(t *testing.T, store *cpaWindowStore) cpaCacheView {
	t.Helper()
	value, err := store.view(context.Background())
	if err != nil {
		t.Fatalf("view: %v", err)
	}
	view, ok := value.(cpaCacheView)
	if !ok {
		t.Fatalf("view type = %T", value)
	}
	return view
}

func cpaWindowOf(t *testing.T, view cpaCacheView, period string) cpaWindow {
	t.Helper()
	window, ok := view.Windows[period]
	if !ok {
		t.Fatalf("window %q missing from %v", period, view.Windows)
	}
	return window
}

func cpaTokens(t *testing.T, hit, miss *string) (string, string) {
	t.Helper()
	if hit == nil || miss == nil {
		if hit != nil || miss != nil {
			t.Fatalf("half-known totals: hit=%v miss=%v", hit, miss)
		}
		return "", ""
	}
	return *hit, *miss
}

// A fresh store is an empty observation, not an unreadable one: both windows
// exist, count nothing and hold no totals, and no coverage start is claimed.
func TestCPAWindowEmptyStoreIsKnownAndEmpty(t *testing.T) {
	store := cpaTestStore(t, t.TempDir())
	view := cpaRead(t, store)
	if view.Since != nil {
		t.Fatalf("since = %v on a store that never recorded", *view.Since)
	}
	for _, period := range []string{"6h", "24h"} {
		window := cpaWindowOf(t, view, period)
		if window.Observed != 0 || window.Measured != 0 {
			t.Fatalf("%s counts = %d/%d", period, window.Observed, window.Measured)
		}
		if hit, miss := cpaTokens(t, window.HitTokens, window.MissTokens); hit != "" || miss != "" {
			t.Fatalf("%s totals = %s/%s, want null", period, hit, miss)
		}
	}
	encoded, err := json.Marshal(view)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded["since"] != nil {
		t.Fatalf("since encoded as %#v", decoded["since"])
	}
	windows, _ := decoded["windows"].(map[string]any)
	empty, _ := windows["6h"].(map[string]any)
	if empty["hitTokens"] != nil || empty["missTokens"] != nil {
		t.Fatalf("unknown totals must be JSON null: %s", encoded)
	}
	if _, ok := empty["observed"].(float64); !ok {
		t.Fatalf("observed must be a JSON number: %s", encoded)
	}
}

// A measured attempt and an attempt the provider did not measure are different
// things: the first feeds the totals, the second only the coverage count.
func TestCPAWindowCountsUnmeasuredAttemptsWithoutInventingTotals(t *testing.T) {
	store := cpaTestStore(t, t.TempDir())
	ctx := context.Background()
	if err := store.record(ctx, cpaTestEvent(cpaTestKey("first"), cpaTestNow.Add(-time.Minute), 80, 20)); err != nil {
		t.Fatalf("record measured: %v", err)
	}
	if err := store.record(ctx, cpaUsageEvent{Key: cpaTestKey("second"), At: cpaTestNow.Add(-2 * time.Minute)}); err != nil {
		t.Fatalf("record unmeasured: %v", err)
	}
	// Half a pair is not a pair.
	zero := int64(0)
	if err := store.record(ctx, cpaUsageEvent{Key: cpaTestKey("third"), At: cpaTestNow.Add(-3 * time.Minute), Hit: &zero}); err != nil {
		t.Fatalf("record half pair: %v", err)
	}
	window := cpaWindowOf(t, cpaRead(t, store), "6h")
	if window.Observed != 3 || window.Measured != 1 {
		t.Fatalf("counts = %d/%d, want 3/1", window.Observed, window.Measured)
	}
	if hit, miss := cpaTokens(t, window.HitTokens, window.MissTokens); hit != "80" || miss != "20" {
		t.Fatalf("totals = %s/%s, want 80/20", hit, miss)
	}
	// Since names the earliest retained attempt, not the moment of connection.
	if view := cpaRead(t, store); view.Since == nil || *view.Since != cpaISO(cpaTestNow.Add(-3*time.Minute).UnixMilli()) {
		t.Fatalf("since = %v", view.Since)
	}
}

// Nothing measured in the window is an unknown total, not zero: a reader must
// not print 0 reads when no record reported a pair.
func TestCPAWindowAllUnmeasuredYieldsNullTotals(t *testing.T) {
	store := cpaTestStore(t, t.TempDir())
	if err := store.record(context.Background(), cpaUsageEvent{Key: cpaTestKey("only"), At: cpaTestNow.Add(-time.Minute)}); err != nil {
		t.Fatal(err)
	}
	window := cpaWindowOf(t, cpaRead(t, store), "24h")
	if window.Observed != 1 || window.Measured != 0 {
		t.Fatalf("counts = %d/%d", window.Observed, window.Measured)
	}
	if hit, miss := cpaTokens(t, window.HitTokens, window.MissTokens); hit != "" || miss != "" {
		t.Fatalf("totals = %s/%s, want null", hit, miss)
	}
}

// The 6h window is half-open: an attempt exactly on the boundary is inside, one
// millisecond earlier is outside.
func TestCPAWindowSixHourBoundary(t *testing.T) {
	store := cpaTestStore(t, t.TempDir())
	ctx := context.Background()
	edge := cpaTestNow.Add(-6 * time.Hour)
	if err := store.record(ctx, cpaTestEvent(cpaTestKey("edge"), edge, 10, 1)); err != nil {
		t.Fatal(err)
	}
	if err := store.record(ctx, cpaTestEvent(cpaTestKey("before"), edge.Add(-time.Millisecond), 900, 100)); err != nil {
		t.Fatal(err)
	}
	if err := store.record(ctx, cpaTestEvent(cpaTestKey("now"), cpaTestNow, 5, 5)); err != nil {
		t.Fatal(err)
	}
	view := cpaRead(t, store)
	six := cpaWindowOf(t, view, "6h")
	// The window is [from, to): the attempt recorded on the read instant is not
	// inside it yet, so only the boundary attempt and the one before it compete.
	if six.Observed != 1 || six.Measured != 1 {
		t.Fatalf("6h counts = %d/%d, want 1/1", six.Observed, six.Measured)
	}
	if hit, miss := cpaTokens(t, six.HitTokens, six.MissTokens); hit != "10" || miss != "1" {
		t.Fatalf("6h totals = %s/%s, want 10/1", hit, miss)
	}
	if want := cpaISO(edge.UnixMilli()); six.From != want {
		t.Fatalf("6h from = %q, want %q", six.From, want)
	}
	if six.To != cpaISO(cpaTestNow.UnixMilli()) {
		t.Fatalf("6h to = %q", six.To)
	}
	day := cpaWindowOf(t, view, "24h")
	if day.Observed != 2 || day.Measured != 2 {
		t.Fatalf("24h counts = %d/%d, want 2/2", day.Observed, day.Measured)
	}
	if hit, _ := cpaTokens(t, day.HitTokens, day.MissTokens); hit != "910" {
		t.Fatalf("24h hit total = %s, want 910", hit)
	}
}

// The 24h window has its own edge, and both windows end at the same instant.
func TestCPAWindowTwentyFourHourBoundary(t *testing.T) {
	store := cpaTestStore(t, t.TempDir())
	ctx := context.Background()
	edge := cpaTestNow.Add(-24 * time.Hour)
	if err := store.record(ctx, cpaTestEvent(cpaTestKey("day-edge"), edge, 7, 3)); err != nil {
		t.Fatal(err)
	}
	if err := store.record(ctx, cpaTestEvent(cpaTestKey("day-before"), edge.Add(-time.Millisecond), 7, 3)); err != nil {
		t.Fatal(err)
	}
	view := cpaRead(t, store)
	day := cpaWindowOf(t, view, "24h")
	if day.Observed != 1 || day.Measured != 1 {
		t.Fatalf("24h counts = %d/%d, want 1/1", day.Observed, day.Measured)
	}
	if day.From != cpaISO(edge.UnixMilli()) {
		t.Fatalf("24h from = %q", day.From)
	}
	six := cpaWindowOf(t, view, "6h")
	if six.Observed != 0 {
		t.Fatalf("6h observed = %d, want 0", six.Observed)
	}
	if six.To != day.To {
		t.Fatalf("windows end at different instants: %q vs %q", six.To, day.To)
	}
}

// Hourly summaries serve whole hours; the hour carrying the window edge must be
// summed row by row, so the two paths agree exactly.
func TestCPAWindowPartialHourMatchesRows(t *testing.T) {
	dir := t.TempDir()
	base := cpaTestNow.Truncate(time.Hour).Add(10 * time.Minute)
	store := cpaTestStore(t, dir)
	ctx := context.Background()
	for i := range 5 {
		at := base.Add(time.Duration(i) * time.Minute)
		if err := store.record(ctx, cpaTestEvent(cpaTestKey("bucket"+strconv.Itoa(i)), at, int64(100+i), int64(i))); err != nil {
			t.Fatal(err)
		}
	}
	full := cpaWindowOf(t, cpaRead(t, store), "6h")
	if hit, miss := cpaTokens(t, full.HitTokens, full.MissTokens); hit != "510" || miss != "10" {
		t.Fatalf("full-hour totals = %s/%s, want 510/10", hit, miss)
	}
	store.close()

	// Reading three minutes in keeps the rows at +0, +1 and +2; the summary
	// alone would report all five.
	cut := cpaWindowOf(t, cpaRead(t, cpaTestStoreAt(t, dir, base.Add(3*time.Minute))), "6h")
	if cut.Observed != 3 || cut.Measured != 3 {
		t.Fatalf("cut counts = %d/%d, want 3/3", cut.Observed, cut.Measured)
	}
	if hit, miss := cpaTokens(t, cut.HitTokens, cut.MissTokens); hit != "303" || miss != "3" {
		t.Fatalf("cut totals = %s/%s, want 303/3", hit, miss)
	}
}

// The attempt key is the dedupe: the same attempt reported twice keeps one row,
// and that holds across a restart because the key lives in the file.
func TestCPAWindowDedupeSurvivesRestart(t *testing.T) {
	dir := t.TempDir()
	key := cpaTestKey("replayed")
	event := cpaTestEvent(key, cpaTestNow.Add(-time.Minute), 40, 4)
	first := cpaTestStore(t, dir)
	for range 3 {
		if err := first.record(context.Background(), event); err != nil {
			t.Fatal(err)
		}
	}
	first.close()

	second := cpaTestStore(t, dir)
	if err := second.record(context.Background(), event); err != nil {
		t.Fatal(err)
	}
	window := cpaWindowOf(t, cpaRead(t, second), "6h")
	if window.Observed != 1 || window.Measured != 1 {
		t.Fatalf("counts = %d/%d after replay, want 1/1", window.Observed, window.Measured)
	}
	if hit, miss := cpaTokens(t, window.HitTokens, window.MissTokens); hit != "40" || miss != "4" {
		t.Fatalf("totals = %s/%s", hit, miss)
	}
}

// Two real retries carry two keys and are two units of coverage, even with the
// same time and the same counters.
func TestCPAWindowKeepsRealRetriesApart(t *testing.T) {
	store := cpaTestStore(t, t.TempDir())
	ctx := context.Background()
	at := cpaTestNow.Add(-time.Minute)
	if err := store.record(ctx, cpaTestEvent(cpaTestKey("attempt-one"), at, 50, 50)); err != nil {
		t.Fatal(err)
	}
	if err := store.record(ctx, cpaTestEvent(cpaTestKey("attempt-two"), at, 50, 50)); err != nil {
		t.Fatal(err)
	}
	window := cpaWindowOf(t, cpaRead(t, store), "6h")
	if window.Observed != 2 || window.Measured != 2 {
		t.Fatalf("counts = %d/%d, want 2/2", window.Observed, window.Measured)
	}
	if hit, miss := cpaTokens(t, window.HitTokens, window.MissTokens); hit != "100" || miss != "100" {
		t.Fatalf("totals = %s/%s, want 100/100", hit, miss)
	}
}

// An event without an identity or a believable time is not a coverage unit, and
// it is not a storage failure either: nothing is written.
func TestCPAWindowRejectsEventsWithoutIdentityOrTime(t *testing.T) {
	store := cpaTestStore(t, t.TempDir())
	ctx := context.Background()
	valid := cpaTestKey("shape")
	zero := int64(0)
	cases := []struct {
		name  string
		event cpaUsageEvent
	}{
		{"no key", cpaTestEvent("", cpaTestNow, 1, 1)},
		{"upper case", cpaTestEvent("ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789", cpaTestNow, 1, 1)},
		{"short key", cpaTestEvent(valid[:63], cpaTestNow, 1, 1)},
		{"non hex", cpaTestEvent(strings.Repeat("z", 64), cpaTestNow, 1, 1)},
		{"no time", cpaUsageEvent{Key: valid, Hit: &zero, Miss: &zero}},
		{"future", cpaTestEvent(valid, cpaTestNow.Add(10*time.Minute), 1, 1)},
		{"expired", cpaTestEvent(valid, cpaTestNow.Add(-49*time.Hour), 1, 1)},
	}
	for _, tc := range cases {
		if err := store.record(ctx, tc.event); !errors.Is(err, errCPAUsageEvent) {
			t.Fatalf("%s: error = %v, want errCPAUsageEvent", tc.name, err)
		}
	}
	if view := cpaRead(t, store); view.Since != nil || cpaWindowOf(t, view, "24h").Observed != 0 {
		t.Fatalf("rejected events were stored: %+v", view)
	}
	// A contradictory counter does not discard a real attempt: the attempt is
	// coverage, the impossible pair is not measurement.
	if err := store.record(ctx, cpaTestEvent(cpaTestKey("negative"), cpaTestNow.Add(-time.Minute), -1, 4)); err != nil {
		t.Fatalf("negative counter: %v", err)
	}
	afterNegative := cpaWindowOf(t, cpaRead(t, store), "6h")
	if afterNegative.Observed != 1 || afterNegative.Measured != 0 {
		t.Fatalf("counts after a contradictory pair = %d/%d, want 1/0", afterNegative.Observed, afterNegative.Measured)
	}
	if hit, miss := cpaTokens(t, afterNegative.HitTokens, afterNegative.MissTokens); hit != "" || miss != "" {
		t.Fatalf("contradictory pair produced totals %s/%s", hit, miss)
	}
	// A small clock skew is tolerated and the row is kept, though a window that
	// ends before that instant cannot show it yet.
	skewedAt := cpaTestNow.Add(4 * time.Minute)
	if err := store.record(ctx, cpaTestEvent(cpaTestKey("skew"), skewedAt, 1, 1)); err != nil {
		t.Fatalf("skewed event: %v", err)
	}
	if cpaWindowOf(t, cpaRead(t, store), "6h").Observed != 1 {
		t.Fatal("a window ending before the attempt must not show it")
	}
	if cpaWindowOf(t, cpaRead(t, cpaTestStoreAt(t, store.dir, skewedAt.Add(time.Minute))), "6h").Observed != 2 {
		t.Fatal("skewed event was not stored")
	}
}

// Tokens beyond 2^53 stay exact: the window totals are decimal text, not
// JavaScript numbers, and SQLite never accumulates them.
func TestCPAWindowTotalsStayExactBeyondSafeIntegers(t *testing.T) {
	store := cpaTestStore(t, t.TempDir())
	ctx := context.Background()
	const large = int64(9007199254740993) // 2^53+1
	for i := range 3 {
		if err := store.record(ctx, cpaTestEvent(cpaTestKey("large"+strconv.Itoa(i)), cpaTestNow.Add(-time.Duration(i+1)*time.Minute), large, large)); err != nil {
			t.Fatal(err)
		}
	}
	window := cpaWindowOf(t, cpaRead(t, store), "24h")
	hit, miss := cpaTokens(t, window.HitTokens, window.MissTokens)
	if hit != "27021597764222979" || miss != "27021597764222979" {
		t.Fatalf("totals = %s/%s", hit, miss)
	}
	encoded, err := json.Marshal(cpaRead(t, store))
	if err != nil {
		t.Fatal(err)
	}
	var decoded struct {
		Windows map[string]struct {
			HitTokens *string `json:"hitTokens"`
		} `json:"windows"`
	}
	if err := json.Unmarshal(encoded, &decoded); err != nil {
		t.Fatal(err)
	}
	total := decoded.Windows["24h"].HitTokens
	if total == nil {
		t.Fatalf("JSON total missing: %s", encoded)
	}
	value, ok := new(big.Int).SetString(*total, 10)
	if !ok || value.String() != "27021597764222979" {
		t.Fatalf("JSON total = %v", *total)
	}
}

// Rows older than the retention are dropped, and a window that starts after the
// cutoff still reports exactly the rows it can see.
func TestCPAWindowPrunesExpiredRows(t *testing.T) {
	dir := t.TempDir()
	store := cpaTestStore(t, dir)
	ctx := context.Background()
	if err := store.record(ctx, cpaTestEvent(cpaTestKey("old"), cpaTestNow.Add(-47*time.Hour-30*time.Minute), 5, 5)); err != nil {
		t.Fatal(err)
	}
	if err := store.record(ctx, cpaTestEvent(cpaTestKey("fresh"), cpaTestNow.Add(-time.Minute), 3, 3)); err != nil {
		t.Fatal(err)
	}
	store.close()

	later := cpaTestStoreAt(t, dir, cpaTestNow.Add(2*time.Hour))
	if err := later.record(ctx, cpaTestEvent(cpaTestKey("newest"), cpaTestNow.Add(2*time.Hour-time.Minute), 1, 1)); err != nil {
		t.Fatal(err)
	}
	var expired int
	err := later.withDB(ctx, func(db *sql.DB) error {
		return db.QueryRowContext(ctx, `SELECT COUNT(*) FROM cpa_usage WHERE key = ?`, cpaTestKey("old")).Scan(&expired)
	})
	if err != nil {
		t.Fatal(err)
	}
	if expired != 0 {
		t.Fatal("expired row survived pruning")
	}
	window := cpaWindowOf(t, cpaRead(t, later), "24h")
	if window.Observed != 2 || window.Measured != 2 {
		t.Fatalf("counts after prune = %d/%d, want 2/2", window.Observed, window.Measured)
	}
	if hit, miss := cpaTokens(t, window.HitTokens, window.MissTokens); hit != "4" || miss != "4" {
		t.Fatalf("totals after prune = %s/%s, want 4/4", hit, miss)
	}
}

// Pruning runs on a schedule, not on every write: a burst of attempts must not
// pay for a delete each time.
func TestCPAWindowPruneIsThrottled(t *testing.T) {
	store := cpaTestStore(t, t.TempDir())
	ctx := context.Background()
	if !store.pruneDue(cpaTestNow) {
		t.Fatal("first prune must be due")
	}
	store.markPruned(cpaTestNow)
	if store.pruneDue(cpaTestNow.Add(cpaWindowPruneEvery - time.Second)) {
		t.Fatal("prune repeated inside the interval")
	}
	if !store.pruneDue(cpaTestNow.Add(cpaWindowPruneEvery)) {
		t.Fatal("prune never became due")
	}
	if err := store.record(ctx, cpaTestEvent(cpaTestKey("throttle"), cpaTestNow.Add(-time.Minute), 1, 1)); err != nil {
		t.Fatal(err)
	}
}

// Concurrent writers must not lose rows or double-count a key.
func TestCPAWindowConcurrentWriters(t *testing.T) {
	store := cpaTestStore(t, t.TempDir())
	const writers = 24
	var group sync.WaitGroup
	for i := range writers {
		group.Add(1)
		go func() {
			defer group.Done()
			key := cpaTestKey("concurrent" + strconv.Itoa(i%12))
			event := cpaTestEvent(key, cpaTestNow.Add(-time.Duration(i+1)*time.Second), 10, 2)
			if err := store.record(context.Background(), event); err != nil {
				t.Errorf("record %d: %v", i, err)
			}
		}()
	}
	group.Wait()
	window := cpaWindowOf(t, cpaRead(t, store), "6h")
	if window.Observed != 12 || window.Measured != 12 {
		t.Fatalf("counts = %d/%d, want 12/12", window.Observed, window.Measured)
	}
	if hit, miss := cpaTokens(t, window.HitTokens, window.MissTokens); hit != "120" || miss != "24" {
		t.Fatalf("totals = %s/%s, want 120/24", hit, miss)
	}
}

// Concurrent readers see one snapshot: a write that lands mid-read is either
// wholly in both windows or wholly out of them, never in one only.
func TestCPAWindowViewIsOneSnapshot(t *testing.T) {
	store := cpaTestStore(t, t.TempDir())
	ctx := context.Background()
	for i := range 40 {
		if err := store.record(ctx, cpaTestEvent(cpaTestKey("seed"+strconv.Itoa(i)), cpaTestNow.Add(-time.Hour), 1, 1)); err != nil {
			t.Fatal(err)
		}
	}
	var group sync.WaitGroup
	stop := make(chan struct{})
	group.Add(1)
	go func() {
		defer group.Done()
		for i := 0; ; i++ {
			select {
			case <-stop:
				return
			default:
			}
			if err := store.record(ctx, cpaTestEvent(cpaTestKey("live"+strconv.Itoa(i)), cpaTestNow.Add(-time.Minute), 1, 1)); err != nil {
				t.Errorf("live record: %v", err)
				return
			}
		}
	}()
	for range 20 {
		view := cpaRead(t, store)
		six, day := cpaWindowOf(t, view, "6h"), cpaWindowOf(t, view, "24h")
		if six.Observed != day.Observed {
			t.Fatalf("windows disagree inside one read: 6h=%d 24h=%d", six.Observed, day.Observed)
		}
	}
	close(stop)
	group.Wait()
	if total := cpaWindowOf(t, cpaRead(t, store), "24h").Observed; total <= 40 {
		t.Fatalf("the writer never reached the store during the reads: %d rows", total)
	}
}

// The store never follows a link or replaces something that is not its own file.
func TestCPAWindowRefusesUnsafePaths(t *testing.T) {
	root := t.TempDir()
	fileAsDir := filepath.Join(root, "not-a-directory")
	if err := os.WriteFile(fileAsDir, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := cpaTestStore(t, fileAsDir).view(context.Background()); !errors.Is(err, errCPAWindowUnsafe) {
		t.Fatalf("directory replaced by a file: %v", err)
	}

	dir := filepath.Join(root, "private")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, cpaWindowFile), 0o700); err != nil {
		t.Fatal(err)
	}
	if _, err := cpaTestStore(t, dir).view(context.Background()); !errors.Is(err, errCPAWindowUnsafe) {
		t.Fatalf("database path occupied by a directory: %v", err)
	}

	sidecarDir := filepath.Join(root, "sidecar")
	if err := os.Mkdir(sidecarDir, 0o700); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(root, "elsewhere")
	if err := os.WriteFile(target, []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(sidecarDir, cpaWindowFile+"-journal")); err != nil {
		t.Skipf("symlinks are unavailable here: %v", err)
	}
	if _, err := cpaTestStore(t, sidecarDir).view(context.Background()); !errors.Is(err, errCPAWindowUnsafe) {
		t.Fatalf("journal symlink followed: %v", err)
	}
	if data, err := os.ReadFile(target); err != nil || string(data) != "x" {
		t.Fatalf("target through the link was modified: %q %v", data, err)
	}
}

// A database this program did not create is never reset, deleted or altered:
// the store reports itself unavailable instead.
func TestCPAWindowLeavesForeignDatabaseUntouched(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, cpaWindowFile)
	foreign, err := sql.Open("sqlite3", cpaDSN(path))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := foreign.Exec(`CREATE TABLE theirs (value TEXT); INSERT INTO theirs VALUES ('keep me')`); err != nil {
		t.Fatal(err)
	}
	if err := foreign.Close(); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}

	store := cpaTestStore(t, dir)
	if _, err := store.view(context.Background()); !errors.Is(err, errCPAWindowForeign) {
		t.Fatalf("foreign database: %v", err)
	}
	if err := store.record(context.Background(), cpaTestEvent(cpaTestKey("foreign"), cpaTestNow, 1, 1)); !errors.Is(err, errCPAWindowForeign) {
		t.Fatalf("record into a foreign database: %v", err)
	}

	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(before) != string(after) {
		t.Fatal("foreign database bytes changed")
	}
	check, err := sql.Open("sqlite3", cpaDSN(path))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = check.Close() }()
	var value string
	if err := check.QueryRow(`SELECT value FROM theirs`).Scan(&value); err != nil || value != "keep me" {
		t.Fatalf("foreign table = %q, %v", value, err)
	}
	var appID int64
	if err := check.QueryRow(`PRAGMA application_id`).Scan(&appID); err != nil || appID != 0 {
		t.Fatalf("foreign application_id = %d, %v", appID, err)
	}
	var ours int64
	if err := check.QueryRow(`SELECT COUNT(*) FROM sqlite_master WHERE name = 'cpa_usage'`).Scan(&ours); err != nil || ours != 0 {
		t.Fatalf("our schema was created in a foreign database: %d, %v", ours, err)
	}
}

// The connection is opened lazily and closing is idempotent; a closed store is
// reported as an error the caller turns into an unavailable window.
func TestCPAWindowLazyOpenAndIdempotentClose(t *testing.T) {
	dir := t.TempDir()
	store := cpaTestStore(t, dir)
	if store.db != nil {
		t.Fatal("store opened a connection before it was used")
	}
	if err := store.record(context.Background(), cpaUsageEvent{Key: cpaTestKey("lazy"), At: cpaTestNow.Add(-time.Minute)}); err != nil {
		t.Fatal(err)
	}
	if store.db == nil {
		t.Fatal("store did not open a connection on first use")
	}
	info, err := os.Stat(filepath.Join(dir, cpaWindowFile))
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS != "windows" && info.Mode().Perm()&0o077 != 0 {
		t.Fatalf("store file mode = %v, want owner-only", info.Mode().Perm())
	}
	store.close()
	store.close()
	if _, err := store.view(context.Background()); !errors.Is(err, errCPAWindowClosed) {
		t.Fatalf("view after close: %v", err)
	}
	if err := store.record(context.Background(), cpaUsageEvent{Key: cpaTestKey("after-close"), At: cpaTestNow.Add(-time.Minute)}); !errors.Is(err, errCPAWindowClosed) {
		t.Fatalf("record after close: %v", err)
	}
}

// Opening a database of unknown ownership must not switch its journal mode: a
// WAL file belonging to something else stays WAL and stays byte-identical.
func TestCPAWindowLeavesForeignWALDatabaseInWAL(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, cpaWindowFile)
	foreign, err := sql.Open("sqlite3", cpaDSN(path))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := foreign.Exec(`PRAGMA journal_mode = WAL; CREATE TABLE theirs (value TEXT); INSERT INTO theirs VALUES ('wal')`); err != nil {
		_ = foreign.Close()
		t.Skipf("WAL is unavailable here: %v", err)
	}
	if err := foreign.Close(); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := cpaTestStore(t, dir).view(context.Background()); !errors.Is(err, errCPAWindowForeign) {
		t.Fatalf("foreign WAL database: %v", err)
	}
	after, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(before) != string(after) {
		t.Fatal("foreign WAL database bytes changed")
	}
	check, err := sql.Open("sqlite3", cpaDSN(path))
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = check.Close() }()
	var mode string
	if err := check.QueryRow(`PRAGMA journal_mode`).Scan(&mode); err != nil || !strings.EqualFold(mode, "wal") {
		t.Fatalf("journal mode = %q, %v", mode, err)
	}
}

// A database of a newer schema, or ours in another journal mode, is refused
// instead of being rewritten.
func TestCPAWindowRefusesUnexpectedOwnFile(t *testing.T) {
	newer := t.TempDir()
	store := cpaTestStore(t, newer)
	if err := store.record(context.Background(), cpaTestEvent(cpaTestKey("seed"), cpaTestNow.Add(-time.Minute), 1, 1)); err != nil {
		t.Fatal(err)
	}
	store.close()
	raw, err := sql.Open("sqlite3", cpaDSN(filepath.Join(newer, cpaWindowFile)))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := raw.Exec(fmt.Sprintf(`PRAGMA user_version = %d`, cpaWindowSchemaVersion+1)); err != nil {
		t.Fatal(err)
	}
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := cpaTestStore(t, newer).view(context.Background()); !errors.Is(err, errCPAWindowVersion) {
		t.Fatalf("newer schema: %v", err)
	}

	moved := t.TempDir()
	own := cpaTestStore(t, moved)
	if err := own.record(context.Background(), cpaTestEvent(cpaTestKey("moved"), cpaTestNow.Add(-time.Minute), 1, 1)); err != nil {
		t.Fatal(err)
	}
	own.close()
	raw, err = sql.Open("sqlite3", cpaDSN(filepath.Join(moved, cpaWindowFile)))
	if err != nil {
		t.Fatal(err)
	}
	var mode string
	if err := raw.QueryRow(`PRAGMA journal_mode = WAL`).Scan(&mode); err != nil {
		_ = raw.Close()
		t.Skipf("WAL is unavailable here: %v", err)
	}
	if err := raw.Close(); err != nil {
		t.Fatal(err)
	}
	if _, err := cpaTestStore(t, moved).view(context.Background()); !errors.Is(err, errCPAWindowJournal) {
		t.Fatalf("unexpected journal mode: %v", err)
	}
}

// A directory name with URI syntax in it must reach SQLite as a path, not as
// connection parameters.
func TestCPAWindowDSNEscapesPathSyntax(t *testing.T) {
	dsn := cpaDSN(filepath.Join("some dir", "with?query", "and#fragment", cpaWindowFile))
	if strings.Contains(strings.SplitN(dsn, "?", 2)[0], "with?query") {
		t.Fatalf("path syntax leaked into the URI path: %s", dsn)
	}
	if !strings.Contains(dsn, "%3F") || !strings.Contains(dsn, "%23") {
		t.Fatalf("reserved characters are not escaped: %s", dsn)
	}
	params := dsn[strings.Index(dsn, "?")+1:]
	if strings.Contains(params, "query") || strings.Contains(params, "fragment") {
		t.Fatalf("directory text became a parameter: %s", dsn)
	}
	if strings.Contains(dsn, "_journal=WAL") {
		t.Fatalf("WAL must not be requested: %s", dsn)
	}

	if runtime.GOOS == "windows" {
		return
	}
	root := t.TempDir()
	dir := filepath.Join(root, "odd?name#here")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	store := cpaTestStore(t, dir)
	if err := store.record(context.Background(), cpaTestEvent(cpaTestKey("odd"), cpaTestNow, 1, 1)); err != nil {
		t.Fatalf("odd directory: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, cpaWindowFile)); err != nil {
		t.Fatalf("store file not created at the odd path: %v", err)
	}
}
