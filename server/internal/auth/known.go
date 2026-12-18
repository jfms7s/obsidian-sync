package auth

import (
	"sync"
	"time"
)

// knownClientTTL is how long a client address that signed in to an account
// keeps skipping that account's ceiling (see takeAttempt). It counts from
// the last sign-in or password re-check that passed from the address.
//
// 30 days: the owner enters the password rarely (a new device, a key
// replacement, a two-step sign-in change), so the window must span the gap
// between two such events, or home stops being known just when the owner
// needs it; a month covers that, and home and office addresses (an IPv4
// lease, an IPv6 /56 delegation) usually last that long. Longer would keep
// an address the owner has left behind (a hotel, a café, a reassigned
// lease) past the ceiling for whoever holds it next; that holder still gets
// only the address's own budget, 5 attempts and then one a minute.
const knownClientTTL = 30 * 24 * time.Hour

// maxKnownPerAccount bounds the addresses remembered per account; a new one
// beyond it forgets the one that signed in least recently. A known address
// has no account-wide cap, only its own budget (60 guesses an hour), so the
// bound also caps guessing by someone holding several of an account's known
// addresses at 8 × 60 an hour. Eight covers a home, an office, a phone's
// changing mobile addresses and some travel.
const maxKnownPerAccount = 8

// knownClients remembers, per account, the client addresses that signed in
// to it in the last knownClientTTL. Only a sign-in or re-check that passed
// adds an entry, and only for an account that exists, so the table grows
// with the accounts, at most maxKnownPerAccount entries each; flooding
// cannot grow it. It is kept in memory: a restart forgets it, and the
// ceiling, which is in memory too, starts afresh.
//
// It is keyed by username, because the ceiling is checked before the account
// is looked up. An account deleted and created again under the same name
// inherits the old account's known addresses until they expire or the
// server restarts; accounts are created only by the admin.
type knownClients struct {
	mu   sync.Mutex
	now  func() time.Time
	seen map[string]map[string]time.Time // account key -> address key -> last success
}

func newKnownClients(now func() time.Time) *knownClients {
	return &knownClients{now: now, seen: map[string]map[string]time.Time{}}
}

// remember records that addr signed in to the account keyed name just now.
// LocalClient is never remembered: every caller without an address shares it.
func (k *knownClients) remember(name, addr string) {
	if addr == LocalClient {
		return
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	now := k.now()
	addrs := k.seen[name]
	if addrs == nil {
		addrs = map[string]time.Time{}
		k.seen[name] = addrs
	}
	for a, at := range addrs {
		if now.Sub(at) > knownClientTTL {
			delete(addrs, a)
		}
	}
	addrs[addr] = now
	if len(addrs) > maxKnownPerAccount {
		oldest, oldestAt := "", now
		for a, at := range addrs {
			if a != addr && (oldest == "" || at.Before(oldestAt)) {
				oldest, oldestAt = a, at
			}
		}
		delete(addrs, oldest)
	}
}

// knows reports whether addr signed in to the account keyed name in the
// last knownClientTTL.
func (k *knownClients) knows(name, addr string) bool {
	if addr == LocalClient {
		return false
	}
	k.mu.Lock()
	defer k.mu.Unlock()
	at, ok := k.seen[name][addr]
	return ok && k.now().Sub(at) <= knownClientTTL
}
