package c

import (
	"math/rand"
	"testing"
)

func TestRolls(t *testing.T) {
	if rand.Intn(10) > 10 {
		t.Fatal("impossible")
	}
}
