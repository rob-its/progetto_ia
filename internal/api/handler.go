package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"readonly-api/internal/auth"
	"readonly-api/internal/store"
)

const (
	defaultLimit = 50
	maxLimit     = 100
	maxOffset    = 1_000_000
)

type dataStore interface {
	ListCustomers(context.Context, store.Page, store.CustomerFilter) ([]store.Customer, error)
	GetCustomer(context.Context, int64) (store.Customer, error)
	ListOrders(context.Context, store.Page, store.OrderFilter) ([]store.Order, error)
	GetOrder(context.Context, int64) (store.Order, error)
	ListInvoices(context.Context, store.Page, store.InvoiceFilter) ([]store.Invoice, error)
	GetInvoice(context.Context, int64) (store.Invoice, error)
}

type Handler struct {
	store  dataStore
	keys   *auth.Keyring
	logger *log.Logger
	now    func() time.Time
}

type pagination struct {
	Limit  int `json:"limit"`
	Offset int `json:"offset"`
}

type listResponse[T any] struct {
	Data       []T        `json:"data"`
	Pagination pagination `json:"pagination"`
}

type errorResponse struct {
	Error apiError `json:"error"`
}

type apiError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func NewHandler(data dataStore, keys *auth.Keyring, logger *log.Logger) http.Handler {
	if logger == nil {
		logger = log.Default()
	}
	handler := &Handler{store: data, keys: keys, logger: logger, now: time.Now}
	return http.HandlerFunc(handler.serveHTTP)
}

func (h *Handler) serveHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cache-Control", "no-store")
	if !h.authenticated(r) {
		w.Header().Set("WWW-Authenticate", `Bearer realm="read-only-api"`)
		writeError(w, http.StatusUnauthorized, "unauthorized", "valid API key required")
		return
	}
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", http.MethodGet)
		writeError(w, http.StatusMethodNotAllowed, "method_not_allowed", "only GET is supported")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	h.route(w, r.WithContext(ctx))
}

func (h *Handler) authenticated(r *http.Request) bool {
	values := r.Header.Values("Authorization")
	if len(values) != 1 {
		return false
	}
	fields := strings.Fields(values[0])
	if len(fields) != 2 || !strings.EqualFold(fields[0], "Bearer") {
		return false
	}
	return h.keys.Authorize(fields[1], h.now())
}

func (h *Handler) route(w http.ResponseWriter, r *http.Request) {
	parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	if len(parts) < 2 || parts[0] != "v1" {
		writeError(w, http.StatusNotFound, "not_found", "resource not found")
		return
	}

	switch parts[1] {
	case "customers":
		h.customers(w, r, parts[2:])
	case "orders":
		h.orders(w, r, parts[2:])
	case "invoices":
		h.invoices(w, r, parts[2:])
	default:
		writeError(w, http.StatusNotFound, "not_found", "resource not found")
	}
}

func (h *Handler) customers(w http.ResponseWriter, r *http.Request, rest []string) {
	switch len(rest) {
	case 0:
		if !onlyQuery(r, "limit", "offset", "name") {
			writeError(w, http.StatusBadRequest, "invalid_query", "unsupported or repeated query parameter")
			return
		}
		page, ok := parsePage(w, r)
		if !ok {
			return
		}
		name := r.URL.Query().Get("name")
		if utf8.RuneCountInString(name) > 100 {
			writeError(w, http.StatusBadRequest, "invalid_query", "name must be at most 100 characters")
			return
		}
		items, err := h.store.ListCustomers(r.Context(), page, store.CustomerFilter{Name: name})
		if err != nil {
			h.internalError(w, "list customers", err)
			return
		}
		writeJSON(w, http.StatusOK, listResponse[store.Customer]{
			Data: items, Pagination: pagination{Limit: page.Limit, Offset: page.Offset},
		})
	case 1:
		if !onlyQuery(r) {
			writeError(w, http.StatusBadRequest, "invalid_query", "this resource does not accept query parameters")
			return
		}
		id, ok := parseID(w, rest[0])
		if !ok {
			return
		}
		item, err := h.store.GetCustomer(r.Context(), id)
		h.writeRecord(w, "get customer", item, err)
	default:
		writeError(w, http.StatusNotFound, "not_found", "resource not found")
	}
}

func (h *Handler) orders(w http.ResponseWriter, r *http.Request, rest []string) {
	switch len(rest) {
	case 0:
		if !onlyQuery(r, "limit", "offset", "customer_id", "status") {
			writeError(w, http.StatusBadRequest, "invalid_query", "unsupported or repeated query parameter")
			return
		}
		page, ok := parsePage(w, r)
		if !ok {
			return
		}
		customerID, ok := parseOptionalID(w, r, "customer_id")
		if !ok {
			return
		}
		status := r.URL.Query().Get("status")
		if !oneOf(status, "", "pending", "processing", "shipped", "cancelled") {
			writeError(w, http.StatusBadRequest, "invalid_query", "unsupported order status")
			return
		}
		items, err := h.store.ListOrders(r.Context(), page, store.OrderFilter{
			CustomerID: customerID, Status: status,
		})
		if err != nil {
			h.internalError(w, "list orders", err)
			return
		}
		writeJSON(w, http.StatusOK, listResponse[store.Order]{
			Data: items, Pagination: pagination{Limit: page.Limit, Offset: page.Offset},
		})
	case 1:
		if !onlyQuery(r) {
			writeError(w, http.StatusBadRequest, "invalid_query", "this resource does not accept query parameters")
			return
		}
		id, ok := parseID(w, rest[0])
		if !ok {
			return
		}
		item, err := h.store.GetOrder(r.Context(), id)
		h.writeRecord(w, "get order", item, err)
	default:
		writeError(w, http.StatusNotFound, "not_found", "resource not found")
	}
}

func (h *Handler) invoices(w http.ResponseWriter, r *http.Request, rest []string) {
	switch len(rest) {
	case 0:
		if !onlyQuery(r, "limit", "offset", "order_id", "status") {
			writeError(w, http.StatusBadRequest, "invalid_query", "unsupported or repeated query parameter")
			return
		}
		page, ok := parsePage(w, r)
		if !ok {
			return
		}
		orderID, ok := parseOptionalID(w, r, "order_id")
		if !ok {
			return
		}
		status := r.URL.Query().Get("status")
		if !oneOf(status, "", "draft", "issued", "paid", "overdue", "void") {
			writeError(w, http.StatusBadRequest, "invalid_query", "unsupported invoice status")
			return
		}
		items, err := h.store.ListInvoices(r.Context(), page, store.InvoiceFilter{
			OrderID: orderID, Status: status,
		})
		if err != nil {
			h.internalError(w, "list invoices", err)
			return
		}
		writeJSON(w, http.StatusOK, listResponse[store.Invoice]{
			Data: items, Pagination: pagination{Limit: page.Limit, Offset: page.Offset},
		})
	case 1:
		if !onlyQuery(r) {
			writeError(w, http.StatusBadRequest, "invalid_query", "this resource does not accept query parameters")
			return
		}
		id, ok := parseID(w, rest[0])
		if !ok {
			return
		}
		item, err := h.store.GetInvoice(r.Context(), id)
		h.writeRecord(w, "get invoice", item, err)
	default:
		writeError(w, http.StatusNotFound, "not_found", "resource not found")
	}
}

func (h *Handler) writeRecord(w http.ResponseWriter, operation string, value any, err error) {
	if errors.Is(err, store.ErrNotFound) {
		writeError(w, http.StatusNotFound, "not_found", "record not found")
		return
	}
	if err != nil {
		h.internalError(w, operation, err)
		return
	}
	writeJSON(w, http.StatusOK, value)
}

func (h *Handler) internalError(w http.ResponseWriter, operation string, err error) {
	h.logger.Printf("%s: %v", operation, err)
	writeError(w, http.StatusInternalServerError, "internal_error", "request could not be completed")
}

func parsePage(w http.ResponseWriter, r *http.Request) (store.Page, bool) {
	limit := defaultLimit
	if value := r.URL.Query().Get("limit"); value != "" {
		parsed, err := strconv.Atoi(value)
		if err != nil || parsed < 1 || parsed > maxLimit {
			writeError(w, http.StatusBadRequest, "invalid_query", fmt.Sprintf("limit must be between 1 and %d", maxLimit))
			return store.Page{}, false
		}
		limit = parsed
	}
	offset := 0
	if value := r.URL.Query().Get("offset"); value != "" {
		parsed, err := strconv.Atoi(value)
		if err != nil || parsed < 0 || parsed > maxOffset {
			writeError(w, http.StatusBadRequest, "invalid_query", fmt.Sprintf("offset must be between 0 and %d", maxOffset))
			return store.Page{}, false
		}
		offset = parsed
	}
	return store.Page{Limit: limit, Offset: offset}, true
}

func parseOptionalID(w http.ResponseWriter, r *http.Request, name string) (int64, bool) {
	value := r.URL.Query().Get(name)
	if value == "" {
		return 0, true
	}
	id, err := strconv.ParseInt(value, 10, 64)
	if err != nil || id < 1 {
		writeError(w, http.StatusBadRequest, "invalid_query", name+" must be a positive integer")
		return 0, false
	}
	return id, true
}

func parseID(w http.ResponseWriter, value string) (int64, bool) {
	id, err := strconv.ParseInt(value, 10, 64)
	if err != nil || id < 1 {
		writeError(w, http.StatusBadRequest, "invalid_id", "record ID must be a positive integer")
		return 0, false
	}
	return id, true
}

func onlyQuery(r *http.Request, allowed ...string) bool {
	allowedSet := make(map[string]struct{}, len(allowed))
	for _, name := range allowed {
		allowedSet[name] = struct{}{}
	}
	for name, values := range r.URL.Query() {
		if _, ok := allowedSet[name]; !ok || len(values) != 1 {
			return false
		}
	}
	return true
}

func oneOf(value string, choices ...string) bool {
	for _, choice := range choices {
		if value == choice {
			return true
		}
	}
	return false
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(value); err != nil {
		log.Printf("encode JSON response: %v", err)
	}
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, errorResponse{Error: apiError{Code: code, Message: message}})
}
