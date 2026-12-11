package main

import (
	"encoding/json"
	"fmt"
	"os"

	"readonly-api/internal/auth"
)

func main() {
	secret, record, err := auth.NewKey()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}

	fmt.Println("API key (shown once; store it securely):")
	fmt.Println(secret)
	fmt.Println("Add this record to the key file (keep existing unexpired records during rotation):")
	if err := json.NewEncoder(os.Stdout).Encode(record); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
