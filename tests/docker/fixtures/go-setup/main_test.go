package main

import (
	"testing"

	"github.com/google/uuid"
)

// go test builds and runs this binary, so it needs the module cache and an executable GOTMPDIR.
func TestNilUUID(t *testing.T) {
	if got := uuid.Nil.String(); got != "00000000-0000-0000-0000-000000000000" {
		t.Fatalf("uuid.Nil = %q", got)
	}
}
