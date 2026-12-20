package domain

import "net/http"

// Code reaches for the transport.
func Code() int {
	return http.StatusOK
}
