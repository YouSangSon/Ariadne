package application

import (
	"context"
	"errors"

	"ariadne/runtime/internal/memory/domain"
)

// OAuthIdentity is what a verified access token grants; Organization is zero when the token carries none.
// Authenticate trims a returned organization and rejects a blank one, as Node normalizes verifier results.
type OAuthIdentity struct {
	Organization domain.OrganizationID
	Scopes       []string
}

var (
	ErrInvalidToken = errors.New("invalid access token")
	// ErrIdentityProviderUnavailable means the keys that would decide about a token could not be loaded.
	ErrIdentityProviderUnavailable = errors.New("authorization server unavailable")
)

// OAuthVerifier returns ErrInvalidToken for a token that is not valid for this resource, and
// ErrIdentityProviderUnavailable when that cannot be decided.
type OAuthVerifier interface {
	Verify(ctx context.Context, token string) (OAuthIdentity, error)
}

// Authenticator accepts a configured static token first and otherwise asks the OAuth verifier.
type Authenticator struct {
	tokens   []domain.StaticToken
	verifier OAuthVerifier
}

// NewAuthenticator takes a nil verifier when OAuth validation is not configured.
func NewAuthenticator(tokens []domain.StaticToken, verifier OAuthVerifier) Authenticator {
	return Authenticator{tokens: tokens, verifier: verifier}
}

// Required reports whether requests must authenticate; with neither credential source the server is open.
func (a Authenticator) Required() bool { return len(a.tokens) > 0 || a.verifier != nil }

func (a Authenticator) Authenticate(ctx context.Context, authorization string) (domain.Principal, error) {
	credential, ok := domain.BearerCredential(authorization)
	if !ok {
		return domain.Principal{}, ErrInvalidToken
	}
	if principal, matched := domain.MatchStaticToken(credential, a.tokens); matched {
		return principal, nil
	}
	if a.verifier == nil {
		return domain.Principal{}, ErrInvalidToken
	}
	identity, err := a.verifier.Verify(ctx, credential)
	if err != nil {
		return domain.Principal{}, err
	}
	principal := domain.Principal{Token: credential, Type: domain.OAuthAuth, Scopes: identity.Scopes}
	if identity.Organization != "" {
		if principal.Organization, ok = domain.ParseOrganizationID(string(identity.Organization)); !ok {
			return domain.Principal{}, ErrInvalidToken
		}
	}
	return principal, nil
}
