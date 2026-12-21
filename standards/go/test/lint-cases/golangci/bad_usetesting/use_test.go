package use

import (
	"os"
	"testing"
)

func TestDir(t *testing.T) {
	t.Parallel()
	dir, err := os.MkdirTemp("", "x")
	if err != nil {
		t.Fatal(err)
	}
	if dir == "" {
		t.Fatal("empty")
	}
}
