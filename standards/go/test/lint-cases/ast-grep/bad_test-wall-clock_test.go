package c

import (
	"testing"
	"time"
)

func TestReadsTheClock(t *testing.T) {
	if time.Now().IsZero() {
		t.Fatal("zero")
	}
}
