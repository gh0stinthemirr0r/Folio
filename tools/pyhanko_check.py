"""Independent PAdES validation with pyHanko. Usage: pyhanko_check.py <pydeps> <file.pdf> [trust-root.der]"""
import json, sys
sys.path.insert(0, sys.argv[1])
from pyhanko.pdf_utils.reader import PdfFileReader
from pyhanko.sign.validation import validate_pdf_signature
from pyhanko_certvalidator import ValidationContext
from asn1crypto import x509 as asn1x509

path = sys.argv[2]
trust = []
if len(sys.argv) > 3:
    trust = [asn1x509.Certificate.load(open(sys.argv[3], "rb").read())]
vc = ValidationContext(trust_roots=trust, allow_fetching=False)
out = []
with open(path, "rb") as f:
    r = PdfFileReader(f, strict=False)
    for sig in r.embedded_signatures:
        st = validate_pdf_signature(sig, vc) if sig.sig_object.get("/SubFilter") != "/ETSI.RFC3161" else None
        if st is None:
            out.append({"field": sig.field_name, "kind": "timestamp"})
            continue
        out.append({
            "field": sig.field_name,
            "intact": st.intact,
            "valid": st.valid,
            "trusted": st.trusted,
            "coverage": str(st.coverage),
            "modification": str(st.modification_level),
            "docmdp_ok": st.docmdp_ok,
            "md": st.md_algorithm,
            "signer": st.signing_cert.subject.human_friendly if st.signing_cert else None,
        })
print(json.dumps(out))
