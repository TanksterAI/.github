package ineffassign

// Pick returns one more than its argument, read from the single assignment.
func Pick(a int) int {
	v := a + 1
	return v
}
