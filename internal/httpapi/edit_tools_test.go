package httpapi

import "testing"

func TestEditPromptsKeepOtherChatActionsSeparate(t *testing.T) {
	for request, want := range map[string]string{
		"Edit the offer acceptance journey to check for a notification.": "offer acceptance",
		"I’d like to edit the checkout flow":                             "checkout",
		"Could you please update our saved “Checkout” flow?":             "Checkout",
		"Change the expected error message for an invalid password.":     "",
		"Remove the withdrawal step from the cancellation journey.":      "",
		"In the checkout journey, also verify the receipt.":              "checkout",
	} {
		got := parseEditRequest(request)
		if got == nil || got.Reference != want {
			t.Errorf("edit prompt %q produced %+v, expected reference %q", request, got, want)
		}
	}
	for _, request := range []string{
		"Add a new journey for checkout", "Run the payment journey", "Save the offer acceptance journey",
		"Add payment as a new journey", "Can we test sign in?", "How do I edit this journey?",
	} {
		if got := parseEditRequest(request); got != nil {
			t.Errorf("unexpected edit for %q", request)
		}
	}
}
