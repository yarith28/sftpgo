// Copyright (C) 2026 SFTPGo contributors
// SPDX-License-Identifier: AGPL-3.0-only

package dataprovider

import (
	"strings"
	"testing"

	"github.com/alexedwards/argon2id"
)

func TestOwnerPasswordLength(t *testing.T) {
	previous, previousParams := config, argon2Params
	t.Cleanup(func() { config, argon2Params = previous, previousParams })
	config.PasswordHashing.Algo = HashingAlgoArgon2ID
	config.PasswordValidation.Users.MinEntropy = 0
	argon2Params = argon2id.DefaultParams
	long := strings.Repeat("例", 620) + "!"
	for _, v := range []string{"x", long} {
		var u User
		u.Password = v
		if err := hashUserPassword(&u, true); err != nil {
			t.Fatal(err)
		}
		if ok, err := argon2id.ComparePasswordAndHash(v, u.Password); err != nil || !ok {
			t.Fatal("full password did not round-trip")
		}
		if ok, err := argon2id.ComparePasswordAndHash(v+"x", u.Password); err != nil || ok {
			t.Fatal("suffix must matter")
		}
	}
	var u User
	u.Password = long
	if hashUserPassword(&u, false) == nil {
		t.Fatal("provisioning guard changed")
	}
	config.PasswordValidation.Users.MinEntropy = 50
	u.Password = "x"
	if hashUserPassword(&u, true) == nil {
		t.Fatal("strength policy ignored")
	}
	config.PasswordHashing.Algo = HashingAlgoBcrypt
	config.PasswordValidation.Users.MinEntropy = 0
	u.Password = long
	if hashUserPassword(&u, true) == nil {
		t.Fatal("bcrypt policy changed")
	}
}
