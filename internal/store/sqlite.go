package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"path/filepath"

	_ "modernc.org/sqlite"
)

var ErrNotFound = errors.New("record not found")

type Store struct {
	db *sql.DB
}

type Page struct {
	Limit  int
	Offset int
}

type CustomerFilter struct {
	Name string
}

type OrderFilter struct {
	CustomerID int64
	Status     string
}

type InvoiceFilter struct {
	OrderID int64
	Status  string
}

type Customer struct {
	ID        int64  `json:"id"`
	Name      string `json:"name"`
	Email     string `json:"email"`
	CreatedAt string `json:"created_at"`
}

type Order struct {
	ID         int64  `json:"id"`
	CustomerID int64  `json:"customer_id"`
	Status     string `json:"status"`
	CreatedAt  string `json:"created_at"`
}

type Invoice struct {
	ID          int64  `json:"id"`
	OrderID     int64  `json:"order_id"`
	AmountCents int64  `json:"amount_cents"`
	Currency    string `json:"currency"`
	Status      string `json:"status"`
	IssuedAt    string `json:"issued_at"`
	DueAt       string `json:"due_at"`
}

func OpenReadOnly(ctx context.Context, path string) (*Store, error) {
	if path == "" {
		return nil, errors.New("database path is required")
	}
	absolutePath, err := filepath.Abs(path)
	if err != nil {
		return nil, fmt.Errorf("resolve database path: %w", err)
	}
	dsnURL := url.URL{Scheme: "file", Path: absolutePath}
	query := dsnURL.Query()
	query.Set("mode", "ro")
	query.Add("_pragma", "query_only(1)")
	query.Add("_pragma", "foreign_keys(1)")
	dsnURL.RawQuery = query.Encode()

	db, err := sql.Open("sqlite", dsnURL.String())
	if err != nil {
		return nil, fmt.Errorf("open SQLite database: %w", err)
	}
	db.SetMaxOpenConns(8)
	db.SetMaxIdleConns(8)
	if err := db.PingContext(ctx); err != nil {
		db.Close()
		return nil, fmt.Errorf("connect to SQLite database: %w", err)
	}
	return &Store{db: db}, nil
}

func (s *Store) Close() error {
	return s.db.Close()
}

func (s *Store) ListCustomers(ctx context.Context, page Page, filter CustomerFilter) ([]Customer, error) {
	query := `SELECT id, name, email, created_at FROM customers`
	args := []any{}
	if filter.Name != "" {
		query += ` WHERE name LIKE ? ESCAPE '\'`
		args = append(args, "%"+escapeLike(filter.Name)+"%")
	}
	query += ` ORDER BY id LIMIT ? OFFSET ?`
	args = append(args, page.Limit, page.Offset)
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("query customers: %w", err)
	}
	defer rows.Close()

	customers := make([]Customer, 0)
	for rows.Next() {
		var customer Customer
		if err := rows.Scan(&customer.ID, &customer.Name, &customer.Email, &customer.CreatedAt); err != nil {
			return nil, fmt.Errorf("scan customer: %w", err)
		}
		customers = append(customers, customer)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("read customers: %w", err)
	}
	return customers, nil
}

func (s *Store) GetCustomer(ctx context.Context, id int64) (Customer, error) {
	var customer Customer
	err := s.db.QueryRowContext(ctx,
		`SELECT id, name, email, created_at FROM customers WHERE id = ?`, id,
	).Scan(&customer.ID, &customer.Name, &customer.Email, &customer.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Customer{}, ErrNotFound
	}
	if err != nil {
		return Customer{}, fmt.Errorf("query customer: %w", err)
	}
	return customer, nil
}

func (s *Store) ListOrders(ctx context.Context, page Page, filter OrderFilter) ([]Order, error) {
	query := `SELECT id, customer_id, status, created_at FROM orders`
	conditions := make([]string, 0, 2)
	args := make([]any, 0, 4)
	if filter.CustomerID > 0 {
		conditions = append(conditions, `customer_id = ?`)
		args = append(args, filter.CustomerID)
	}
	if filter.Status != "" {
		conditions = append(conditions, `status = ?`)
		args = append(args, filter.Status)
	}
	query += whereClause(conditions)
	query += ` ORDER BY id LIMIT ? OFFSET ?`
	args = append(args, page.Limit, page.Offset)
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("query orders: %w", err)
	}
	defer rows.Close()

	orders := make([]Order, 0)
	for rows.Next() {
		var order Order
		if err := rows.Scan(&order.ID, &order.CustomerID, &order.Status, &order.CreatedAt); err != nil {
			return nil, fmt.Errorf("scan order: %w", err)
		}
		orders = append(orders, order)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("read orders: %w", err)
	}
	return orders, nil
}

func (s *Store) GetOrder(ctx context.Context, id int64) (Order, error) {
	var order Order
	err := s.db.QueryRowContext(ctx,
		`SELECT id, customer_id, status, created_at FROM orders WHERE id = ?`, id,
	).Scan(&order.ID, &order.CustomerID, &order.Status, &order.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Order{}, ErrNotFound
	}
	if err != nil {
		return Order{}, fmt.Errorf("query order: %w", err)
	}
	return order, nil
}

func (s *Store) ListInvoices(ctx context.Context, page Page, filter InvoiceFilter) ([]Invoice, error) {
	query := `SELECT id, order_id, amount_cents, currency, status, issued_at, due_at FROM invoices`
	conditions := make([]string, 0, 2)
	args := make([]any, 0, 4)
	if filter.OrderID > 0 {
		conditions = append(conditions, `order_id = ?`)
		args = append(args, filter.OrderID)
	}
	if filter.Status != "" {
		conditions = append(conditions, `status = ?`)
		args = append(args, filter.Status)
	}
	query += whereClause(conditions)
	query += ` ORDER BY id LIMIT ? OFFSET ?`
	args = append(args, page.Limit, page.Offset)
	rows, err := s.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("query invoices: %w", err)
	}
	defer rows.Close()

	invoices := make([]Invoice, 0)
	for rows.Next() {
		var invoice Invoice
		if err := rows.Scan(&invoice.ID, &invoice.OrderID, &invoice.AmountCents, &invoice.Currency,
			&invoice.Status, &invoice.IssuedAt, &invoice.DueAt); err != nil {
			return nil, fmt.Errorf("scan invoice: %w", err)
		}
		invoices = append(invoices, invoice)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("read invoices: %w", err)
	}
	return invoices, nil
}

func (s *Store) GetInvoice(ctx context.Context, id int64) (Invoice, error) {
	var invoice Invoice
	err := s.db.QueryRowContext(ctx,
		`SELECT id, order_id, amount_cents, currency, status, issued_at, due_at FROM invoices WHERE id = ?`, id,
	).Scan(&invoice.ID, &invoice.OrderID, &invoice.AmountCents, &invoice.Currency,
		&invoice.Status, &invoice.IssuedAt, &invoice.DueAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Invoice{}, ErrNotFound
	}
	if err != nil {
		return Invoice{}, fmt.Errorf("query invoice: %w", err)
	}
	return invoice, nil
}

func whereClause(conditions []string) string {
	if len(conditions) == 0 {
		return ""
	}
	query := ` WHERE `
	for i, condition := range conditions {
		if i > 0 {
			query += ` AND `
		}
		query += condition
	}
	return query
}

func escapeLike(value string) string {
	escaped := make([]rune, 0, len(value))
	for _, character := range value {
		if character == '%' || character == '_' || character == '\\' {
			escaped = append(escaped, '\\')
		}
		escaped = append(escaped, character)
	}
	return string(escaped)
}
