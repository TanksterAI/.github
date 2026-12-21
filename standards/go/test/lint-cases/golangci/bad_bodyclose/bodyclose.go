package bodyclose

import "net/http"

// Status never closes the body.
func Status(url string) (int, error) {
	resp, err := http.Get(url) //nolint:gosec,noctx // the sample proves bodyclose only
	if err != nil {
		return 0, err
	}
	return resp.StatusCode, nil
}
