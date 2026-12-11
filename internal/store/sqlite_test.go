package store

import (
	"context"
	"database/sql"
	"path/filepath"
	"testing"
	"time"
)

func TestOpenReadOnlyRejectsWrites(t *testing.T) {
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
		INSERT INTO customers (name, email, created_at) VALUES ('Ada Lovelace', 'ada@example.test', '2026-01-01');
	`)
	if err != nil {
		t.Fatal(err)
	}
	if err := setup.Close(); err != nil {
		t.Fatal(err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	data, err := OpenReadOnly(ctx, path)
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()

	customers, err := data.ListCustomers(ctx, Page{Limit: 10}, CustomerFilter{})
	if err != nil {
		t.Fatal(err)
	}
	if len(customers) != 1 || customers[0].Name != "Ada Lovelace" {
		t.Fatalf("unexpected customers: %#v", customers)
	}
	if _, err := data.db.ExecContext(ctx, `INSERT INTO customers (name, email, created_at) VALUES ('Grace Hopper', 'grace@example.test', '2026-01-02')`); err == nil {
		t.Fatal("write succeeded on a read-only database")
	}
}

func TestListCustomersTreatsLikeWildcardsLiterally(t *testing.T) {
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
		INSERT INTO customers (name, email, created_at) VALUES
			('100% Real', 'percent@example.test', '2026-01-01'),
			('100X Real', 'x@example.test', '2026-01-01');
	`)
	if err != nil {
		t.Fatal(err)
	}
	if err := setup.Close(); err != nil {
		t.Fatal(err)
	}
	data, err := OpenReadOnly(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer data.Close()
	customers, err := data.ListCustomers(context.Background(), Page{Limit: 10}, CustomerFilter{Name: "%"})
	if err != nil {
		t.Fatal(err)
	}
	if len(customers) != 1 || customers[0].Name != "100% Real" {
		t.Fatalf("wildcard was not treated literally: %#v", customers)
	}
}
