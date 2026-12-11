package api

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"readonly-api/internal/auth"
	"readonly-api/internal/store"
)

const testAPIKey = "roapi_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"

func newTestHandler(t *testing.T) http.Handler {
	t.Helper()
	path := filepath.Join(t.TempDir(), "customer.sqlite")
	setup, err := sql.Open("sqlite", path)
	if err != nil {
		t.Fatal(err)
	}
	_, err = setup.Exec(`
		CREATE TABLE customers (
			id INTEGER PRIMARY KEY,
			name TEXT NOT NULL,
			email TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
		CREATE TABLE orders (
			id INTEGER PRIMARY KEY,
			customer_id INTEGER NOT NULL,
			status TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
		CREATE TABLE invoices (
			id INTEGER PRIMARY KEY,
			order_id INTEGER NOT NULL,
			amount_cents INTEGER NOT NULL,
			currency TEXT NOT NULL,
			status TEXT NOT NULL,
			issued_at TEXT NOT NULL,
			due_at TEXT NOT NULL
		);
		INSERT INTO customers (name, email, created_at) VALUES
			('Ada Lovelace', 'ada@example.test', '2026-01-01'),
			('Grace Hopper', 'grace@example.test', '2026-01-02');
		INSERT INTO orders (customer_id, status, created_at) VALUES
			(1, 'pending', '2026-01-03');
		INSERT INTO invoices (order_id, amount_cents, currency, status, issued_at, due_at) VALUES
			(1, 1200, 'USD', 'issued', '2026-01-04', '2026-02-04');
	`)
	if err != nil {
		t.Fatal(err)
	}
	if err := setup.Close(); err != nil {
		t.Fatal(err)
	}

	data, err := store.OpenReadOnly(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := data.Close(); err != nil {
			t.Errorf("close database: %v", err)
		}
	})
	digest := sha256.Sum256([]byte(testAPIKey))
	keyring, err := auth.NewKeyring([]auth.KeyRecord{{
		ID: "test", SHA256: hex.EncodeToString(digest[:]), ExpiresAt: time.Now().Add(time.Hour),
	}}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	return NewHandler(data, keyring, log.New(io.Discard, "", 0))
}

func request(handler http.Handler, method, target, key string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, nil)
	if key != "" {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, req)
	return recorder
}

func TestProtectedResourcesAndReadOnlyMethods(t *testing.T) {
	handler := newTestHandler(t)
	if got := request(handler, http.MethodGet, "/v1/customers", "").Code; got != http.StatusUnauthorized {
		t.Fatalf("unauthenticated request status = %d, want 401", got)
	}
	response := request(handler, http.MethodGet, "/v1/customers?limit=1", testAPIKey)
	if response.Code != http.StatusOK {
		t.Fatalf("GET status = %d, body = %s", response.Code, response.Body)
	}
	if !strings.Contains(response.Body.String(), `"name":"Ada Lovelace"`) ||
		!strings.Contains(response.Body.String(), `"limit":1`) {
		t.Fatalf("unexpected list response: %s", response.Body)
	}
	response = request(handler, http.MethodPost, "/v1/customers", testAPIKey)
	if response.Code != http.StatusMethodNotAllowed || response.Header().Get("Allow") != http.MethodGet {
		t.Fatalf("POST response = %d, Allow=%q", response.Code, response.Header().Get("Allow"))
	}
}

func TestFiltersPaginationAndValidation(t *testing.T) {
	handler := newTestHandler(t)
	response := request(handler, http.MethodGet, "/v1/orders?customer_id=1&status=pending", testAPIKey)
	if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `"customer_id":1`) {
		t.Fatalf("filtered orders response = %d, body = %s", response.Code, response.Body)
	}
	response = request(handler, http.MethodGet, "/v1/customers?limit=101", testAPIKey)
	if response.Code != http.StatusBadRequest {
		t.Fatalf("oversized page response = %d, want 400", response.Code)
	}
	response = request(handler, http.MethodGet, "/v1/customers?name=x&name=y", testAPIKey)
	if response.Code != http.StatusBadRequest {
		t.Fatalf("repeated filter response = %d, want 400", response.Code)
	}
	response = request(handler, http.MethodGet, "/v1/customers/1", testAPIKey)
	if response.Code != http.StatusOK || !strings.Contains(response.Body.String(), `"email":"ada@example.test"`) {
		t.Fatalf("customer detail response = %d, body = %s", response.Code, response.Body)
	}
	response = request(handler, http.MethodGet, "/v1/customers/999", testAPIKey)
	if response.Code != http.StatusNotFound {
		t.Fatalf("missing customer response = %d, want 404", response.Code)
	}
	response = request(handler, http.MethodGet, "/v1/customers/1?limit=10", testAPIKey)
	if response.Code != http.StatusBadRequest {
		t.Fatalf("detail query response = %d, want 400", response.Code)
	}
}
