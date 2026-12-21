package c

import (
	"testing"
	"time"
)

func TestUsesRealTimers(t *testing.T) {
	timer := time.NewTimer(time.Millisecond)
	defer timer.Stop()
	for range time.Tick(time.Millisecond) {
		break
	}
	if timer == nil {
		t.Fatal("no timer")
	}
}
