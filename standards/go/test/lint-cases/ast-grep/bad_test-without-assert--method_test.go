package c

import "testing"

type suite struct{}

func (s *suite) TestChecksNothingInAMethod(t *testing.T) {
	_ = s
}
