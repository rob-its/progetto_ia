package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
	"strings"
	"time"
)

const (
	KeyLifetime     = 90 * 24 * time.Hour
	maxKeyFileBytes = 1 << 20
)

var keyIDPattern = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)

type KeyRecord struct {
	ID        string    `json:"id"`
	SHA256    string    `json:"sha256"`
	ExpiresAt time.Time `json:"expires_at"`
}

type keyFile struct {
	Keys []KeyRecord `json:"keys"`
}

type keyEntry struct {
	digest    [sha256.Size]byte
	expiresAt time.Time
}

type Keyring struct {
	entries []keyEntry
}

func NewKey() (string, KeyRecord, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", KeyRecord{}, fmt.Errorf("generate API key: %w", err)
	}

	now := time.Now().UTC()
	secret := "roapi_" + base64.RawURLEncoding.EncodeToString(raw)
	digest := sha256.Sum256([]byte(secret))
	record := KeyRecord{
		ID:        fmt.Sprintf("key-%s-%s", now.Format("20060102"), hex.EncodeToString(raw[:4])),
		SHA256:    hex.EncodeToString(digest[:]),
		ExpiresAt: now.Add(KeyLifetime),
	}
	return secret, record, nil
}

func LoadKeyring(path string, now time.Time) (*Keyring, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("open API key file: %w", err)
	}
	defer file.Close()

	info, err := file.Stat()
	if err != nil {
		return nil, fmt.Errorf("stat API key file: %w", err)
	}
	if info.Size() > maxKeyFileBytes {
		return nil, fmt.Errorf("API key file exceeds %d bytes", maxKeyFileBytes)
	}

	decoder := json.NewDecoder(io.LimitReader(file, maxKeyFileBytes))
	decoder.DisallowUnknownFields()
	var config keyFile
	if err := decoder.Decode(&config); err != nil {
		return nil, fmt.Errorf("decode API key file: %w", err)
	}
	if err := decoder.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		if err == nil {
			return nil, errors.New("API key file must contain one JSON value")
		}
		return nil, fmt.Errorf("decode trailing API key file data: %w", err)
	}
	return NewKeyring(config.Keys, now)
}

func NewKeyring(records []KeyRecord, now time.Time) (*Keyring, error) {
	if len(records) == 0 {
		return nil, errors.New("API key file must contain at least one key")
	}

	entries := make([]keyEntry, 0, len(records))
	ids := make(map[string]struct{}, len(records))
	active := 0
	for _, record := range records {
		if !keyIDPattern.MatchString(record.ID) {
			return nil, fmt.Errorf("invalid API key ID %q", record.ID)
		}
		if _, exists := ids[record.ID]; exists {
			return nil, fmt.Errorf("duplicate API key ID %q", record.ID)
		}
		ids[record.ID] = struct{}{}

		digestBytes, err := hex.DecodeString(record.SHA256)
		if err != nil || len(digestBytes) != sha256.Size {
			return nil, fmt.Errorf("API key %q must have a 32-byte SHA-256 digest", record.ID)
		}
		if record.ExpiresAt.IsZero() {
			return nil, fmt.Errorf("API key %q is missing expires_at", record.ID)
		}
		if now.Before(record.ExpiresAt) {
			active++
		}
		var digest [sha256.Size]byte
		copy(digest[:], digestBytes)
		entries = append(entries, keyEntry{digest: digest, expiresAt: record.ExpiresAt})
	}
	if active == 0 {
		return nil, errors.New("API key file has no unexpired keys")
	}
	return &Keyring{entries: entries}, nil
}

func (k *Keyring) Authorize(secret string, now time.Time) bool {
	const prefix = "roapi_"
	if k == nil || !strings.HasPrefix(secret, prefix) || len(secret) > 64 {
		return false
	}
	raw, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(secret, prefix))
	if err != nil || len(raw) != 32 {
		return false
	}
	digest := sha256.Sum256([]byte(secret))
	authorized := 0
	for _, entry := range k.entries {
		matches := subtle.ConstantTimeCompare(digest[:], entry.digest[:])
		active := 0
		if now.Before(entry.expiresAt) {
			active = 1
		}
		authorized |= matches & active
	}
	return authorized == 1
}
