package main

import (
	"context"
	"database/sql"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	_ "github.com/mattn/go-sqlite3"
)

// The installation-wide cache window keeps one row per provider attempt. Token
// totals are stored as decimal text and added in Go: a window easily exceeds the
// exact range of a JavaScript number, and SQLite's own SUM raises an error once
// an integer accumulator overflows instead of widening.
const (
	cpaWindowFile = "cpa-usage.db"
	// Both rolling windows end at the read instant, so a retention of two whole
	// days always covers the longer one with room for a late delivery. Expired
	// rows are pruned on the write path, at most once per interval.
	cpaWindowRetention  = 48 * time.Hour
	cpaWindowFutureSkew = 5 * time.Minute
	cpaWindowPruneEvery = 10 * time.Minute
	cpaWindowLayout     = "2006-01-02T15:04:05.000Z"
	// A wedged database must not hold the shared read lock for the whole
	// dashboard timeout: our own reads give up quickly.
	cpaWindowBusyTimeout = 2 * time.Second
	cpaWindowReadBudget  = 5 * time.Second
	// Marks the file as ours. A database created by something else is never
	// altered, and an unmarked database is only claimed when it is empty.
	cpaWindowAppID = 0x42494C49 // "BILI"
	// Older schema versions are upgraded in place; a newer one is left alone.
	cpaWindowSchemaVersion = 1
	// The SQLite header carries its magic in the first 16 bytes and the
	// application_id at offset 68, big-endian.
	cpaSQLiteMagic = "SQLite format 3\x00"
	cpaHeaderSize  = 100
	cpaAppIDOffset = 68
)

// What cpaInspect found at the database path.
const (
	cpaFileMissing = iota
	cpaFileEmpty
	cpaFileOwned
)

var (
	errCPAWindowClosed = errors.New("installation cache window is closed")
	errCPAWindowUnsafe = errors.New("installation cache storage is not a private regular file")
	// errCPAWindowJournal reports our database in a journal mode this store does
	// not use. Switching it could disturb the file, so it is not touched.
	errCPAWindowJournal = errors.New("installation cache database is in an unexpected journal mode")
	// errCPAWindowVersion reports our database written by a newer schema.
	errCPAWindowVersion = errors.New("installation cache database is newer than this build")
	// errCPAWindowForeign reports a database at our path that this program did
	// not create. It is left untouched.
	errCPAWindowForeign = errors.New("installation cache path holds a foreign database")
	// errCPAUsageEvent reports an event that carries no coverage unit: a missing
	// or unusable attempt key, a missing time, or a time outside the retained
	// range. Nothing was written, and this is not a storage failure.
	errCPAUsageEvent = errors.New("cpa usage event has no usable identity or time")
)

// cpaUsageEvent is one provider attempt as the relay observed it. Key is the
// stable per-attempt identifier; Hit and Miss are the provider's own cache
// counters, both present only when the same record proved both halves.
type cpaUsageEvent struct {
	Key  string
	At   time.Time
	Hit  *int64
	Miss *int64
}

type cpaWindow struct {
	From       string  `json:"from"`
	To         string  `json:"to"`
	Observed   int64   `json:"observed"`
	Measured   int64   `json:"measured"`
	HitTokens  *string `json:"hitTokens"`
	MissTokens *string `json:"missTokens"`
}

// cpaCacheView is the dashboard payload. Since is the earliest attempt still
// retained, not the moment the plugin started observing: coverage before it is
// simply absent and is never promised.
type cpaCacheView struct {
	Since   *string              `json:"since"`
	Windows map[string]cpaWindow `json:"windows"`
}

var cpaWindowPeriods = []struct {
	name string
	span time.Duration
}{
	{"6h", 6 * time.Hour},
	{"24h", 24 * time.Hour},
}

// cpaWindowStore is the zero-value installation window store. The connection is
// opened on the first call, so a plugin that never sees a provider attempt never
// touches the disk. dir, now and retention are test seams.
type cpaWindowStore struct {
	mu        sync.Mutex
	db        *sql.DB
	opening   chan struct{}
	closed    bool
	pruneMu   sync.Mutex
	prunedAt  time.Time
	dir       string
	now       func() time.Time
	retention time.Duration
}

func (s *cpaWindowStore) clock() time.Time {
	if s.now != nil {
		return s.now().UTC()
	}
	return time.Now().UTC()
}

func (s *cpaWindowStore) keep() time.Duration {
	if s.retention > 0 {
		return s.retention
	}
	return cpaWindowRetention
}

// record stores one attempt. A repeated key is the same attempt reported twice,
// not a new one; two keys that differ are two real attempts even when their times
// and counters match.
func (s *cpaWindowStore) record(ctx context.Context, event cpaUsageEvent) error {
	now := s.clock()
	at, hit, miss, measured, err := s.normalize(event, now)
	if err != nil {
		return err
	}
	ctx, cancel := cpaBudget(ctx)
	defer cancel()
	return s.withDB(ctx, func(db *sql.DB) error {
		due := s.pruneDue(now)
		if err := s.insert(ctx, db, event.Key, at, hit, miss, measured, due, now); err != nil {
			return err
		}
		if due {
			s.markPruned(now)
		}
		return nil
	})
}

// view returns the rolling 6h and 24h windows ending at one shared instant, read
// from one snapshot so a delivery that lands mid-read cannot appear in one
// window and miss the other. An empty store is an object with no observations,
// distinct from an unreadable store, which the caller reports as null.
func (s *cpaWindowStore) view(ctx context.Context) (any, error) {
	ctx, cancel := cpaBudget(ctx)
	defer cancel()
	var view cpaCacheView
	err := s.withDB(ctx, func(db *sql.DB) error {
		to := s.clock().UnixMilli()
		// One deferred transaction holds a shared read lock from the first SELECT
		// to COMMIT, so every query below sees the same snapshot. The driver
		// ignores TxOptions.ReadOnly, so the guarantee comes from the transaction
		// itself; the context bounds the wait for the single connection.
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			return err
		}
		defer func() { _ = tx.Rollback() }()
		since, err := cpaEarliest(ctx, tx)
		if err != nil {
			return err
		}
		if since != nil {
			formatted := cpaISO(*since)
			view.Since = &formatted
		}
		view.Windows = make(map[string]cpaWindow, len(cpaWindowPeriods))
		for _, period := range cpaWindowPeriods {
			from := to - int64(period.span/time.Millisecond)
			window, err := cpaWindowBetween(ctx, tx, from, to)
			if err != nil {
				return err
			}
			window.From, window.To = cpaISO(from), cpaISO(to)
			view.Windows[period.name] = window
		}
		return tx.Commit()
	})
	if err != nil {
		return nil, err
	}
	return view, nil
}

func (s *cpaWindowStore) close() {
	s.mu.Lock()
	db := s.db
	s.db = nil
	s.closed = true
	s.mu.Unlock()
	if db != nil {
		_ = db.Close()
	}
}

// cpaBudget bounds our own database work so a stuck file cannot hold the shared
// read lock until the dashboard request itself times out.
func cpaBudget(ctx context.Context) (context.Context, context.CancelFunc) {
	if deadline, ok := ctx.Deadline(); ok && time.Until(deadline) < cpaWindowReadBudget {
		return context.WithCancel(ctx)
	}
	return context.WithTimeout(ctx, cpaWindowReadBudget)
}

// normalize turns an event into stored values. Coverage counts only attempts
// that have an identity and a time inside the retained range: a keyless sample
// cannot be told apart from a retry of another one, so it is not a unit of
// coverage and nothing is written for it.
func (s *cpaWindowStore) normalize(event cpaUsageEvent, now time.Time) (at int64, hit, miss string, measured bool, err error) {
	if !cpaAttemptKey(event.Key) || event.At.IsZero() {
		return 0, "", "", false, errCPAUsageEvent
	}
	if event.At.After(now.Add(cpaWindowFutureSkew)) || event.At.Before(now.Add(-s.keep())) {
		return 0, "", "", false, errCPAUsageEvent
	}
	// A contradictory counter does not discard a real attempt: the attempt is
	// coverage, the impossible pair is not measurement.
	if event.Hit != nil && event.Miss != nil && *event.Hit >= 0 && *event.Miss >= 0 {
		return event.At.UnixMilli(), strconv.FormatInt(*event.Hit, 10), strconv.FormatInt(*event.Miss, 10), true, nil
	}
	return event.At.UnixMilli(), "", "", false, nil
}

func cpaAttemptKey(key string) bool {
	if len(key) != 64 {
		return false
	}
	for i := range len(key) {
		c := key[i]
		if (c < '0' || c > '9') && (c < 'a' || c > 'f') {
			return false
		}
	}
	return true
}

// withDB hands out the shared connection. The first caller opens it outside the
// lock while the others wait on a channel: a stuck open must not block close, and
// close must not leave a waiter behind, so every waiter also watches its context.
func (s *cpaWindowStore) withDB(ctx context.Context, work func(*sql.DB) error) error {
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		s.mu.Lock()
		if s.closed {
			s.mu.Unlock()
			return errCPAWindowClosed
		}
		if s.db != nil {
			db := s.db
			s.mu.Unlock()
			return work(db)
		}
		if wait := s.opening; wait != nil {
			s.mu.Unlock()
			select {
			case <-wait:
				continue
			case <-ctx.Done():
				return ctx.Err()
			}
		}
		opening := make(chan struct{})
		s.opening = opening
		s.mu.Unlock()

		db, err := s.open(ctx)

		s.mu.Lock()
		s.opening = nil
		if err == nil && s.closed {
			// close ran while the file was being opened: release it here.
			_ = db.Close()
			err = errCPAWindowClosed
		}
		if err == nil {
			s.db = db
		}
		s.mu.Unlock()
		close(opening)

		if err != nil {
			return err
		}
		return work(db)
	}
}

func (s *cpaWindowStore) directory() (string, error) {
	if s.dir != "" {
		return s.dir, nil
	}
	library, err := ownLibraryPath()
	if err != nil {
		return "", err
	}
	root, err := runtimeDataRoot(library)
	if err != nil {
		return "", err
	}
	return filepath.Join(root, "sessions"), nil
}

func (s *cpaWindowStore) open(ctx context.Context) (*sql.DB, error) {
	dir, err := s.directory()
	if err != nil {
		return nil, err
	}
	if err := cpaPrivateDirectory(dir); err != nil {
		return nil, err
	}
	path := filepath.Join(dir, cpaWindowFile)
	// Ownership is decided from the file header before any read-write connection
	// exists: opening somebody else's database could recover their hot journal.
	state, err := cpaInspect(path)
	if err != nil {
		return nil, err
	}
	sidecars := []string{path + "-journal", path + "-wal", path + "-shm"}
	if state == cpaFileOwned {
		// Recovery is ours to perform, but a link or a special file at a sidecar
		// name would redirect SQLite's writes.
		if err := cpaCheckSidecars(sidecars, false); err != nil {
			return nil, err
		}
	} else {
		// Someone's journal next to a file without our marker is their pending
		// work, so the store refuses instead of recovering it.
		if err := cpaCheckSidecars(sidecars, true); err != nil {
			return nil, err
		}
		if err := cpaPrivateFile(path); err != nil {
			return nil, err
		}
	}
	// A plain rollback journal, not WAL: the CPA directory may live on a network
	// share, and SQLite does not support WAL across machines.
	db, err := sql.Open("sqlite3", cpaDSN(path))
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	if err := db.PingContext(ctx); err != nil {
		_ = db.Close()
		return nil, err
	}
	if err := cpaClaim(ctx, db); err != nil {
		_ = db.Close()
		return nil, err
	}
	return db, nil
}

// cpaInspect reads the SQLite header without opening the database: a path that is
// missing or empty is new, a file carrying our application_id is ours, and
// anything else is refused untouched.
func cpaInspect(path string) (int, error) {
	info, err := os.Lstat(path)
	if errors.Is(err, os.ErrNotExist) {
		return cpaFileMissing, nil
	}
	if err != nil {
		return 0, err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return 0, fmt.Errorf("%w: %s", errCPAWindowUnsafe, path)
	}
	if info.Size() == 0 {
		return cpaFileEmpty, nil
	}
	file, err := os.Open(path)
	if err != nil {
		return 0, err
	}
	defer func() { _ = file.Close() }()
	header := make([]byte, cpaHeaderSize)
	n, readErr := io.ReadFull(file, header)
	if readErr != nil && !errors.Is(readErr, io.ErrUnexpectedEOF) && !errors.Is(readErr, io.EOF) {
		return 0, readErr
	}
	if n < cpaHeaderSize || string(header[:len(cpaSQLiteMagic)]) != cpaSQLiteMagic {
		return 0, fmt.Errorf("%w: %s has no SQLite header", errCPAWindowForeign, path)
	}
	if binary.BigEndian.Uint32(header[cpaAppIDOffset:]) != cpaWindowAppID {
		return 0, fmt.Errorf("%w: %s does not carry this store's marker", errCPAWindowForeign, path)
	}
	return cpaFileOwned, nil
}

func cpaCheckSidecars(paths []string, refuseExisting bool) error {
	for _, path := range paths {
		info, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return fmt.Errorf("%w: %s", errCPAWindowUnsafe, path)
		}
		if refuseExisting {
			return fmt.Errorf("%w: %s would need recovery", errCPAWindowForeign, path)
		}
	}
	return nil
}

// cpaDSN names the database for the driver. For an ordinary path the conversion
// is SQLite's documented one for file: URIs: backslashes become slashes,
// repeated slashes collapse, and a drive letter gets a slash in front. A Windows
// UNC path cannot be expressed that way without SQLITE_ALLOW_URI_AUTHORITY, which
// this build does not set, so on Windows it is passed as an ordinary filename
// instead; Windows forbids '?' in such names, so no query text can be mistaken
// for part of the path. Nothing here is written into the file: the busy timeout
// and the synchronous level are per-connection settings, and the journal mode is
// left alone because the driver applies every parameter while opening the file,
// before this program knows whether the database is its own.
func cpaDSN(path string) string {
	params := url.Values{}
	params.Set("_busy_timeout", strconv.FormatInt(cpaWindowBusyTimeout.Milliseconds(), 10))
	params.Set("_sync", "FULL")
	if runtime.GOOS == "windows" && (strings.HasPrefix(path, `\\`) || strings.HasPrefix(path, "//")) {
		return path + "?" + params.Encode()
	}
	converted := filepath.ToSlash(path)
	for strings.Contains(converted, "//") {
		converted = strings.ReplaceAll(converted, "//", "/")
	}
	if len(converted) >= 2 && converted[0] != '/' && converted[1] == ':' {
		converted = "/" + converted
	}
	escaped := (&url.URL{Path: converted}).EscapedPath()
	return "file:" + escaped + "?" + params.Encode()
}

const cpaWindowSchema = `
CREATE TABLE IF NOT EXISTS cpa_usage (
	key TEXT PRIMARY KEY NOT NULL,
	at INTEGER NOT NULL,
	hit TEXT,
	miss TEXT
);
CREATE INDEX IF NOT EXISTS cpa_usage_at ON cpa_usage (at);
CREATE TABLE IF NOT EXISTS cpa_hour (
	hour INTEGER PRIMARY KEY NOT NULL,
	observed INTEGER NOT NULL,
	measured INTEGER NOT NULL,
	hit TEXT NOT NULL,
	miss TEXT NOT NULL
);`

// cpaClaim settles ownership with reads, then takes the schema under one write
// transaction. A file created by someone else is never reset, deleted,
// re-journaled or otherwise modified: the store reports itself unavailable.
func cpaClaim(ctx context.Context, db *sql.DB) error {
	conn, err := db.Conn(ctx)
	if err != nil {
		return err
	}
	defer func() { _ = conn.Close() }()
	appID, version, err := cpaReadIdentity(ctx, conn)
	if err != nil {
		return err
	}
	// Reading the mode does not change it. Our store uses a rollback journal; a
	// file in another mode was moved or reconfigured behind our back.
	var mode string
	if err := conn.QueryRowContext(ctx, "PRAGMA journal_mode").Scan(&mode); err != nil {
		return err
	}
	if mode != "delete" {
		return fmt.Errorf("%w: journal mode %q", errCPAWindowJournal, mode)
	}
	if version > cpaWindowSchemaVersion {
		return fmt.Errorf("%w: version %d", errCPAWindowVersion, version)
	}
	// BEGIN IMMEDIATE keeps two processes from claiming the same fresh file.
	if _, err := conn.ExecContext(ctx, "BEGIN IMMEDIATE"); err != nil {
		return err
	}
	committed := false
	defer func() {
		if !committed {
			_, _ = conn.ExecContext(context.Background(), "ROLLBACK")
		}
	}()
	// Another process may have claimed the file between the read and the lock.
	lockedID, lockedVersion, err := cpaReadIdentity(ctx, conn)
	if err != nil {
		return err
	}
	if lockedID != appID && lockedID != 0 {
		return errCPAWindowForeign
	}
	if lockedID == 0 {
		if _, err := conn.ExecContext(ctx, fmt.Sprintf("PRAGMA application_id = %d", cpaWindowAppID)); err != nil {
			return err
		}
	}
	// A version is only ever raised, never lowered.
	if lockedVersion < cpaWindowSchemaVersion {
		if _, err := conn.ExecContext(ctx, fmt.Sprintf("PRAGMA user_version = %d", cpaWindowSchemaVersion)); err != nil {
			return err
		}
	}
	if _, err := conn.ExecContext(ctx, cpaWindowSchema); err != nil {
		return err
	}
	if _, err := conn.ExecContext(ctx, "COMMIT"); err != nil {
		return err
	}
	committed = true
	return nil
}

// cpaReadIdentity returns application_id and user_version, refusing a database
// that holds any object of its own while carrying no marker of ours.
func cpaReadIdentity(ctx context.Context, conn *sql.Conn) (int64, int64, error) {
	var appID int64
	if err := conn.QueryRowContext(ctx, "PRAGMA application_id").Scan(&appID); err != nil {
		return 0, 0, err
	}
	if appID != 0 && appID != cpaWindowAppID {
		return 0, 0, errCPAWindowForeign
	}
	// GLOB keeps '_' literal, so this matches only names that really start with
	// "sqlite_" and not, for example, "sqliteX...".
	if appID == 0 {
		var objects int64
		if err := conn.QueryRowContext(ctx, `SELECT COUNT(*) FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'`).Scan(&objects); err != nil {
			return 0, 0, err
		}
		if objects > 0 {
			return 0, 0, errCPAWindowForeign
		}
	}
	var version int64
	if err := conn.QueryRowContext(ctx, "PRAGMA user_version").Scan(&version); err != nil {
		return 0, 0, err
	}
	return appID, version, nil
}

// cpaPrivateDirectory refuses to follow a link or a file where the store expects
// a directory, and creates a missing one owner-only.
func cpaPrivateDirectory(dir string) error {
	info, err := os.Lstat(dir)
	if errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
		if info, err = os.Lstat(dir); err != nil {
			return err
		}
	} else if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return fmt.Errorf("%w: %s is not a directory", errCPAWindowUnsafe, dir)
	}
	return nil
}

// cpaPrivateFile creates the store file owner-only and refuses to replace a link,
// a directory or a special file already sitting at that path.
func cpaPrivateFile(path string) error {
	info, err := os.Lstat(path)
	switch {
	case err == nil:
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return fmt.Errorf("%w: %s", errCPAWindowUnsafe, path)
		}
		return nil
	case !errors.Is(err, os.ErrNotExist):
		return err
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
	if errors.Is(err, os.ErrExist) {
		return cpaPrivateFile(path)
	}
	if err != nil {
		return err
	}
	return file.Close()
}

func (s *cpaWindowStore) insert(ctx context.Context, db *sql.DB, key string, at int64, hit, miss string, measured, prune bool, now time.Time) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	// The primary key is the dedupe: an attempt reported twice, including after a
	// restart, keeps one row; two different attempts keep two. The first
	// statement of the transaction is the write, so a deferred BEGIN never has to
	// upgrade a read lock while another reader holds it.
	result, err := tx.ExecContext(ctx, `INSERT INTO cpa_usage (key, at, hit, miss) VALUES (?, ?, ?, ?)
		ON CONFLICT (key) DO NOTHING`, key, at, cpaNullable(measured, hit), cpaNullable(measured, miss))
	if err != nil {
		return err
	}
	inserted, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if inserted > 0 {
		if err := cpaAddHour(ctx, tx, at, measured, hit, miss); err != nil {
			return err
		}
	}
	if prune {
		if err := cpaPrune(ctx, tx, now, s.keep()); err != nil {
			return err
		}
	}
	return tx.Commit()
}

func cpaNullable(measured bool, value string) any {
	if !measured {
		return nil
	}
	return value
}

// cpaAddHour keeps exact per-hour totals next to the rows so a window read never
// scans a day of attempts: only the two partial hours are read row by row.
func cpaAddHour(ctx context.Context, tx *sql.Tx, at int64, measured bool, hit, miss string) error {
	hour := at - at%int64(time.Hour/time.Millisecond)
	var observed, seen int64
	hitTotal, missTotal := "0", "0"
	err := tx.QueryRowContext(ctx, `SELECT observed, measured, hit, miss FROM cpa_hour WHERE hour = ?`, hour).
		Scan(&observed, &seen, &hitTotal, &missTotal)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	observed++
	if measured {
		seen++
		if hitTotal, err = cpaAddDecimal(hitTotal, hit); err != nil {
			return err
		}
		if missTotal, err = cpaAddDecimal(missTotal, miss); err != nil {
			return err
		}
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO cpa_hour (hour, observed, measured, hit, miss) VALUES (?, ?, ?, ?, ?)
		ON CONFLICT (hour) DO UPDATE SET observed = excluded.observed, measured = excluded.measured, hit = excluded.hit, miss = excluded.miss`,
		hour, observed, seen, hitTotal, missTotal)
	return err
}

func cpaAddDecimal(total, value string) (string, error) {
	sum, ok := new(big.Int).SetString(total, 10)
	if !ok || sum.Sign() < 0 {
		return "", fmt.Errorf("%w: unusable token total", errCPAWindowUnsafe)
	}
	add, ok := new(big.Int).SetString(value, 10)
	if !ok || add.Sign() < 0 {
		return "", fmt.Errorf("%w: unusable token count", errCPAWindowUnsafe)
	}
	return sum.Add(sum, add).String(), nil
}

// cpaPrune drops everything older than the retention with one threshold. Whole
// hours below it go with their summary rows; the hour straddling the cutoff
// keeps its summary, and the rolling windows never reach that far back, so a
// stale remainder there cannot leak into a window.
func cpaPrune(ctx context.Context, tx *sql.Tx, now time.Time, keep time.Duration) error {
	hourMs := int64(time.Hour / time.Millisecond)
	cutoff := now.Add(-keep).UnixMilli()
	if _, err := tx.ExecContext(ctx, `DELETE FROM cpa_usage WHERE at < ?`, cutoff); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `DELETE FROM cpa_hour WHERE hour < ?`, cutoff-cutoff%hourMs)
	return err
}

func (s *cpaWindowStore) pruneDue(now time.Time) bool {
	s.pruneMu.Lock()
	defer s.pruneMu.Unlock()
	return s.prunedAt.IsZero() || now.Sub(s.prunedAt) >= cpaWindowPruneEvery
}

func (s *cpaWindowStore) markPruned(now time.Time) {
	s.pruneMu.Lock()
	defer s.pruneMu.Unlock()
	if now.After(s.prunedAt) {
		s.prunedAt = now
	}
}

func cpaEarliest(ctx context.Context, tx *sql.Tx) (*int64, error) {
	var at sql.NullInt64
	if err := tx.QueryRowContext(ctx, `SELECT MIN(at) FROM cpa_usage`).Scan(&at); err != nil {
		return nil, err
	}
	if !at.Valid {
		return nil, nil
	}
	value := at.Int64
	return &value, nil
}

// cpaWindowBetween sums a half-open range [from, to). Whole hours come from the
// summary, the two cut hours are read row by row so the edge is exact.
func cpaWindowBetween(ctx context.Context, tx *sql.Tx, from, to int64) (cpaWindow, error) {
	var window cpaWindow
	hit, miss := new(big.Int), new(big.Int)
	if to <= from {
		return window, nil
	}
	hourMs := int64(time.Hour / time.Millisecond)
	firstHour, lastHour := from-from%hourMs, (to-1)-(to-1)%hourMs
	type bucket struct {
		observed, measured int64
		hit, miss          string
	}
	buckets := make(map[int64]bucket)
	rows, err := tx.QueryContext(ctx, `SELECT hour, observed, measured, hit, miss FROM cpa_hour WHERE hour >= ? AND hour <= ?`, firstHour, lastHour)
	if err != nil {
		return window, err
	}
	for rows.Next() {
		var hour int64
		var b bucket
		if err := rows.Scan(&hour, &b.observed, &b.measured, &b.hit, &b.miss); err != nil {
			_ = rows.Close()
			return window, err
		}
		buckets[hour] = b
	}
	_ = rows.Close()
	if err := rows.Err(); err != nil {
		return window, err
	}
	for hour := firstHour; hour <= lastHour; hour += hourMs {
		start, end := hour, hour+hourMs
		if start < from {
			start = from
		}
		if end > to {
			end = to
		}
		if start >= end {
			continue
		}
		b, stored := buckets[hour]
		if !stored {
			// No summary for this hour: fall back to the rows rather than
			// reporting zero coverage.
			if err := cpaAddRows(ctx, tx, start, end, &window, hit, miss); err != nil {
				return window, err
			}
			continue
		}
		if start == hour && end == hour+hourMs {
			window.Observed += b.observed
			window.Measured += b.measured
			if b.measured > 0 {
				if hit, err = cpaAddBig(hit, b.hit); err != nil {
					return window, err
				}
				if miss, err = cpaAddBig(miss, b.miss); err != nil {
					return window, err
				}
			}
			continue
		}
		if err := cpaAddRows(ctx, tx, start, end, &window, hit, miss); err != nil {
			return window, err
		}
	}
	if window.Measured > 0 {
		hits, misses := hit.String(), miss.String()
		window.HitTokens, window.MissTokens = &hits, &misses
	}
	return window, nil
}

func cpaAddRows(ctx context.Context, tx *sql.Tx, from, to int64, window *cpaWindow, hit, miss *big.Int) error {
	rows, err := tx.QueryContext(ctx, `SELECT hit, miss FROM cpa_usage WHERE at >= ? AND at < ?`, from, to)
	if err != nil {
		return err
	}
	defer func() { _ = rows.Close() }()
	for rows.Next() {
		var hits, misses sql.NullString
		if err := rows.Scan(&hits, &misses); err != nil {
			return err
		}
		window.Observed++
		if !hits.Valid || !misses.Valid {
			continue
		}
		window.Measured++
		if _, err := cpaAddBig(hit, hits.String); err != nil {
			return err
		}
		if _, err := cpaAddBig(miss, misses.String); err != nil {
			return err
		}
	}
	return rows.Err()
}

func cpaAddBig(total *big.Int, value string) (*big.Int, error) {
	add, ok := new(big.Int).SetString(strings.TrimSpace(value), 10)
	if !ok || add.Sign() < 0 {
		return nil, fmt.Errorf("%w: unusable token total", errCPAWindowUnsafe)
	}
	return total.Add(total, add), nil
}

func cpaISO(ms int64) string {
	return time.UnixMilli(ms).UTC().Format(cpaWindowLayout)
}
