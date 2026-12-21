package c

import (
	"testing"
	"time"
)

func TestTakesTimeAsInput(t *testing.T) {
	now := time.Unix(1, 0)
	if now.IsZero() {
		t.Fatal("zero")
	}
}
