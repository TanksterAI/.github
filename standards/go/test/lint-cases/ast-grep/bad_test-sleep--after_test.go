package c

import (
	"testing"
	"time"
)

func TestWaitsOnATimer(t *testing.T) {
	<-time.After(time.Millisecond)
	if 1 != 1 {
		t.Fatal("math")
	}
}
