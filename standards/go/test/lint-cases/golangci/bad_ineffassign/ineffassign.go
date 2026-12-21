package ineffassign

// Pick overwrites its first assignment.
func Pick(a int) int {
	v := a
	v = 5
	return v
}
