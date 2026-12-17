def default(item, qty, subtotal, tax=None, total=None, currency="EUR"):
    # In --cli-mode call, stdout is diverted to stderr and prefixed with [<step>] by the caller flow.
    if tax is None or total is None:
        print(f"formatted item label for {item}", flush=True)
        return {
            "summary": f"{qty}x {item} ({subtotal:.2f} {currency} before tax)",
            "subtotal_formatted": f"{subtotal:.2f} {currency}",
            "runtime": "python",
        }
    print(f"formatted receipt for {item}", flush=True)
    return {
        "summary": f"{qty}x {item}: {total:.2f} {currency} (subtotal {subtotal:.2f}, tax {tax:.2f})",
        "total_formatted": f"{total:.2f} {currency}",
        "runtime": "python",
    }
