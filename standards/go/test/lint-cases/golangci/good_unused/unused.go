package unused

func helper() int { return 1 }

// Public uses the helper.
func Public() int { return helper() }
