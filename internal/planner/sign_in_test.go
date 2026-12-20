package planner

import (
	"strings"
	"testing"
)

func TestSignInUsesOnlyNamedControlsInThatFrontend(t *testing.T) {
	evidence := []string{"auth API username", "Page /login Email address Password Sign in Recent requests"}
	const output = `{"options":[{"source":1,"method":"password","path":"/login","identifier":"Email address","password":"Password","submit":"Sign in","success_role":"heading","success_name":"Recent requests"}]}`
	options, err := parseSignIn(output, evidence)
	if err != nil || len(options) != 1 || options[0].SuccessName != "Recent requests" || options[0].Identifier != "Email address" {
		t.Fatal(options, err)
	}
	for _, bad := range []string{
		output + ` {}`, `{"options":null}`, `{}`,
		strings.Replace(output, `"source":1`, `"source":2`, 1),
		strings.Replace(output, `"source":1`, `"source":-1`, 1),
		strings.Replace(output, `"method":"password"`, `"method":"execute"`, 1),
		strings.Replace(output, `"source":1`, `"source":1,"secret_env":"QA_TEST_SOMETHING"`, 1),
		strings.Replace(output, `"source":1`, `"source":1,"steps":[]`, 1),
	} {
		if _, err := parseSignIn(bad, evidence); err == nil {
			t.Fatalf("accepted %s", bad)
		}
	}
	for _, badPath := range []string{"//host/", "/../login", "/%2fhost", "/login?x=y", "https://example.org/", "/[team]/login"} {
		got, err := parseSignIn(strings.Replace(output, "/login", badPath, 1), evidence)
		if err != nil || got[0].Path != "" || got[0].Submit != "Sign in" {
			t.Fatal(got, err)
		}
	}
	partial := strings.NewReplacer("Recent requests", "Welcome back", "Email address", "username").Replace(output)
	got, err := parseSignIn(partial, evidence)
	if err != nil || got[0].SuccessName != "" || got[0].SuccessRole != "" || got[0].Identifier != "" || got[0].Password != "Password" {
		t.Fatal(got, err)
	}
}
