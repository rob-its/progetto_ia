package auth

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestNewKeyCanBeAuthorizedAndExpires(t *testing.T) {
	now := time.Now().UTC()
	secret, record, err := NewKey()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(secret, "roapi_") {
		t.Fatalf("key does not have the expected prefix: %q", secret)
	}
	if got, want := record.ExpiresAt.Sub(time.Now().UTC()), KeyLifetime; got < want-time.Second || got > want+time.Second {
		t.Fatalf("key lifetime = %s, want approximately %s", got, want)
	}
	keyring, err := NewKeyring([]KeyRecord{record}, now)
	if err != nil {
		t.Fatal(err)
	}
	if !keyring.Authorize(secret, now) {
		t.Fatal("new key was not authorized")
	}
	if keyring.Authorize(secret, record.ExpiresAt) {
		t.Fatal("expired key was authorized")
	}
	if keyring.Authorize(secret+"x", now) {
		t.Fatal("incorrect key was authorized")
	}
	digest := sha256.Sum256([]byte("weak-key"))
	weakKeyring, err := NewKeyring([]KeyRecord{{
		ID: "weak", SHA256: hex.EncodeToString(digest[:]), ExpiresAt: now.Add(time.Hour),
	}}, now)
	if err != nil {
		t.Fatal(err)
	}
	if weakKeyring.Authorize("weak-key", now) {
		t.Fatal("non-generated key format was authorized")
	}
}

func TestKeyringSupportsRotationOverlapAndRejectsDuplicateIDs(t *testing.T) {
	now := time.Now().UTC()
	oldSecret, oldRecord, err := NewKey()
	if err != nil {
		t.Fatal(err)
	}
	newSecret, newRecord, err := NewKey()
	if err != nil {
		t.Fatal(err)
	}
	oldRecord.ID = "old"
	oldRecord.ExpiresAt = now.Add(time.Hour)
	newRecord.ID = "new"
	records := []KeyRecord{oldRecord, newRecord}
	keyring, err := NewKeyring(records, now)
	if err != nil {
		t.Fatal(err)
	}
	if !keyring.Authorize(oldSecret, now) || !keyring.Authorize(newSecret, now) {
		t.Fatal("both keys should work during the rotation overlap")
	}
	if _, err := NewKeyring([]KeyRecord{records[0], records[0]}, now); err == nil {
		t.Fatal("duplicate key IDs were accepted")
	}
}

func TestLoadKeyringRejectsMalformedConfiguration(t *testing.T) {
	path := filepath.Join(t.TempDir(), "keys.json")
	if err := os.WriteFile(path, []byte(`{"keys":[]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadKeyring(path, time.Now()); err == nil {
		t.Fatal("empty key ring was accepted")
	}

	record := KeyRecord{
		ID:        "valid",
		SHA256:    strings.Repeat("a", 64),
		ExpiresAt: time.Now().Add(time.Hour),
	}
	data, err := json.Marshal(keyFile{Keys: []KeyRecord{record}})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, append(data, []byte(` {}`)...), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := LoadKeyring(path, time.Now()); err == nil {
		t.Fatal("trailing JSON value was accepted")
	}
}
