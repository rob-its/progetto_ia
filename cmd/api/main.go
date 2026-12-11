package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"readonly-api/internal/api"
	"readonly-api/internal/auth"
	"readonly-api/internal/store"
)

func main() {
	logger := log.New(os.Stdout, "readonly-api: ", log.LstdFlags|log.LUTC)
	databasePath := os.Getenv("DB_PATH")
	if databasePath == "" {
		logger.Fatal("DB_PATH is required")
	}
	keyPath := os.Getenv("API_KEYS_PATH")
	if keyPath == "" {
		logger.Fatal("API_KEYS_PATH is required")
	}

	keys, err := auth.LoadKeyring(keyPath, time.Now())
	if err != nil {
		logger.Fatalf("load API keys: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	data, err := store.OpenReadOnly(ctx, databasePath)
	if err != nil {
		logger.Fatalf("open read-only database: %v", err)
	}
	defer data.Close()

	address := os.Getenv("LISTEN_ADDR")
	if address == "" {
		address = ":8080"
	}
	server := &http.Server{
		Addr:              address,
		Handler:           api.NewHandler(data, keys, logger),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	serverErrors := make(chan error, 1)
	go func() {
		logger.Printf("listening on %s", address)
		serverErrors <- server.ListenAndServe()
	}()

	signals, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	select {
	case err := <-serverErrors:
		if !errors.Is(err, http.ErrServerClosed) {
			logger.Fatalf("serve HTTP: %v", err)
		}
	case <-signals.Done():
		shutdownCtx, shutdownCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer shutdownCancel()
		if err := server.Shutdown(shutdownCtx); err != nil {
			logger.Printf("graceful shutdown failed: %v", err)
			if closeErr := server.Close(); closeErr != nil {
				logger.Printf("close HTTP server: %v", closeErr)
			}
		}
	}
}
