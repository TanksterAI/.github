package c

import (
	"testing"
	"time"
)

func TestWaits(t *testing.T) {
	time.Sleep(time.Millisecond)
	if 1 != 1 {
		t.Fatal("math")
	}
}
