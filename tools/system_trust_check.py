"""Validates signed PDFs with pyHanko, trusting the roots this computer's own store holds as Python's ssl module reads
them, not as Node does, so that Folio's verdicts with "also trust what this computer trusts" can be set beside an
outside one.

Usage: python -I tools/system_trust_check.py <pydeps> <file.pdf>...

Prints JSON: for each file and signature, whether it is intact, valid and trusted, and the root its chain ends at.
On Windows the roots are those in the Trusted Root Certification Authorities stores (ROOT and AuthRoot); elsewhere,
those in the bundle OpenSSL is configured with. Revocation is not fetched: the question here is only whom the computer
trusts.
"""
import json, os, ssl, sys

pydeps, files = sys.argv[1], sys.argv[2:]
sys.path.insert(0, pydeps)
from asn1crypto import pem, x509 as asn1_x509
from pyhanko.pdf_utils.reader import PdfFileReader
from pyhanko.sign.validation import validate_pdf_signature
from pyhanko_certvalidator import ValidationContext


def system_roots():
    ders = []
    if sys.platform == 'win32':
        for store in ('ROOT', 'AuthRoot'):
            try:
                ders += [der for der, encoding, _trust in ssl.enum_certificates(store) if encoding == 'x509_asn']
            except OSError:
                pass
    else:
        paths = ssl.get_default_verify_paths()
        for path in [paths.cafile, paths.openssl_cafile]:
            if path and os.path.exists(path):
                with open(path, 'rb') as f:
                    ders += [der for _t, _h, der in pem.unarmor(f.read(), multiple=True)]
                break
    seen, out = set(), []
    for der in ders:
        if der in seen:
            continue
        seen.add(der)
        try:
            out.append(asn1_x509.Certificate.load(der))
        except ValueError:
            pass
    return out


roots = system_roots()
context = ValidationContext(trust_roots=roots, allow_fetching=False, revocation_mode='soft-fail')
report = {'roots': len(roots), 'files': {}}
for path in files:
    sigs = []
    with open(path, 'rb') as f:
        try:
            reader = PdfFileReader(f, strict=False)
            # Signing services often encrypt with an empty password to open, so that only changes are limited.
            if reader.encrypted:
                reader.decrypt('')
            embedded = list(reader.embedded_signatures)
        except Exception as e:  # noqa: BLE001 - every failure is reported, none hidden
            report['files'][os.path.basename(path)] = [{'error': f'{type(e).__name__}: {e}'[:300]}]
            continue
        for sig in embedded:
            try:
                status = validate_pdf_signature(sig, context)
                anchor = None
                if status.validation_path is not None:
                    anchor = status.validation_path[0].subject.human_friendly
                sigs.append({'field': sig.field_name, 'intact': status.intact, 'valid': status.valid, 'trusted': status.trusted, 'root': anchor, 'signer': status.signing_cert.subject.human_friendly})
            except Exception as e:  # noqa: BLE001 - every failure is reported, none hidden
                sigs.append({'field': sig.field_name, 'error': f'{type(e).__name__}: {e}'[:300]})
    report['files'][os.path.basename(path)] = sigs
print(json.dumps(report, indent=1))
