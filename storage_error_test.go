package main

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// A hold by another writer is a storage refusal, not a timeout: the caller may
// retry once the other process exits, and a 504 would invite a retry of the
// wrong kind.
func TestSessionStoreBusyStaysStorageFailure(t *testing.T) {
	dataRoot := t.TempDir()
	first, err := claimSessionStore(context.Background(), dataRoot, time.Second)
	if err != nil {
		t.Fatalf("first writer did not claim the store: %v", err)
	}
	defer first.release()
	second, claimErr := claimSessionStore(context.Background(), dataRoot, 100*time.Millisecond)
	if second != nil {
		second.release()
		t.Fatal("second writer shared the store with the first")
	}
	if !errors.Is(claimErr, errSessionStore) || !errors.Is(claimErr, errSessionStoreBusy) {
		t.Fatalf("contended claim = %v, want the busy class", claimErr)
	}
	if errors.Is(claimErr, context.DeadlineExceeded) {
		t.Fatalf("bounded wait leaked the deadline sentinel: %v", claimErr)
	}
	if errors.Is(claimErr, errSessionStoreFull) || errors.Is(claimErr, errSessionStoreDenied) {
		t.Fatalf("contended claim was classified as another refusal: %v", claimErr)
	}
	if failure := engineFailure(&engineStartupError{stage: "storage", cause: claimErr}); failure.HTTPStatus == 504 {
		t.Fatalf("busy store reported as a gateway timeout: %+v", failure)
	}
}

// A canceled parent is not a store refusal. It must stay a cancellation so the
// caller does not retry a request the client already abandoned.
func TestSessionStoreCancellationIsNotStorage(t *testing.T) {
	dataRoot := t.TempDir()
	first, err := claimSessionStore(context.Background(), dataRoot, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer first.release()
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	store, claimErr := claimSessionStore(ctx, dataRoot, time.Second)
	if store != nil {
		store.release()
		t.Fatal("canceled caller claimed a held store")
	}
	if !errors.Is(claimErr, context.Canceled) {
		t.Fatalf("canceled claim = %v, want context.Canceled", claimErr)
	}
	if errors.Is(claimErr, errSessionStore) || errors.Is(claimErr, errSessionStoreBusy) {
		t.Fatalf("cancellation was classified as a storage refusal: %v", claimErr)
	}
}

// The full-volume class needs proof that this process writes the store. The same
// errno from the lock-file open proves nothing and must not be tagged.
func TestSessionStoreFullClassNeedsOwnedProbe(t *testing.T) {
	full := storageFullErrno()
	for _, tc := range []struct {
		name   string
		proven bool
		want   error
	}{
		{"owned probe", true, errSessionStoreFull},
		{"unproven open", false, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cause := &os.PathError{Op: "open", Path: filepath.Join("secret-dir", "file"), Err: full}
			err := newSessionStoreError(cause, tc.proven)
			if !errors.Is(err, errSessionStore) {
				t.Fatalf("refusal lost its general class: %v", err)
			}
			if tc.want == nil {
				if errors.Is(err, errSessionStoreFull) {
					t.Fatalf("unproven errno was tagged as a full store: %v", err)
				}
			} else if !errors.Is(err, tc.want) {
				t.Fatalf("owned probe = %v, want the full-store class", err)
			}
			if !errors.Is(err, full) {
				t.Fatalf("refusal dropped the OS errno: %v", err)
			}
			if strings.Contains(err.Error(), "secret-dir") {
				t.Fatalf("refusal leaked a path: %q", err.Error())
			}
		})
	}
}

// An unclassified failure stays generic. ENOSPC anywhere else in the plugin is
// not evidence about the session store.
func TestSessionStoreRefusalNeedsAnErrno(t *testing.T) {
	err := newSessionStoreError(errors.New("secret-dir: something else"), true)
	if errors.Is(err, errSessionStoreFull) || errors.Is(err, errSessionStoreDenied) || errors.Is(err, errSessionStoreBusy) {
		t.Fatalf("errno-less failure was classified: %v", err)
	}
	if !errors.Is(err, errSessionStore) {
		t.Fatalf("generic failure lost its class: %v", err)
	}
	if strings.Contains(err.Error(), "secret-dir") {
		t.Fatalf("generic failure leaked a path: %q", err.Error())
	}
}

// The startup reason names the specific refusal without a client path, so an
// operator can tell a full volume from a permission problem.
func TestStartupReasonNamesStorageRefusal(t *testing.T) {
	cause := newSessionStoreError(&os.PathError{Op: "write", Path: filepath.Join(t.TempDir(), "x"), Err: storageFullErrno()}, true)
	startup := &engineStartupError{stage: "storage", cause: cause}
	message := startup.Error()
	if !strings.Contains(message, errSessionStoreFull.Error()) || !strings.Contains(message, "storage") {
		t.Fatalf("startup reason = %q", message)
	}
	if strings.Contains(message, os.TempDir()) {
		t.Fatalf("startup reason leaked a path: %q", message)
	}
	if !errors.Is(startup, errSessionStoreFull) || !errors.Is(startup, errSessionStore) {
		t.Fatalf("startup error lost its storage class: %v", startup)
	}
}
