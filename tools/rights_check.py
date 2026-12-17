"""A document protected through a Folio server, looked at by qpdf through pikepdf and by pdfminer: what the encryption is, what it allows, and whether it opens.

Usage: python rights_check.py <protected.pdf> <password from the server> <pydeps>
"""
import json
import sys

path, password, pydeps = sys.argv[1:4]
sys.path.insert(0, pydeps)
import pikepdf  # noqa: E402

out = {}
try:
    pikepdf.open(path).close()
    out['withoutPassword'] = 'opened'
except pikepdf.PasswordError:
    out['withoutPassword'] = 'refused'
with pikepdf.open(path, password=password) as pdf:
    enc = pdf.encryption
    out['method'] = str(enc.stream_method).split('.')[-1]
    out['bits'] = enc.bits
    allow = pdf.allow
    out['print'] = bool(allow.print_lowres or allow.print_highres)
    out['extract'] = bool(allow.extract)
    out['modify'] = bool(allow.modify_other)
    rights = pdf.trailer.Encrypt.get('/FolioRights')
    out['server'] = str(rights.Server) if rights is not None else None
    out['id'] = str(rights.Id) if rights is not None else None
# pdfminer, a reader of its own, decrypts it with the same password and finds the text. It says, as a warning, that the file asks
# for its text not to be taken out, which is the limit the owner set.
import logging  # noqa: E402

from pdfminer.high_level import extract_text  # noqa: E402

warnings = []


class Keep(logging.Handler):
    def emit(self, record):
        warnings.append(record.getMessage())


logging.getLogger('pdfminer').addHandler(Keep())
logging.getLogger('pdfminer').propagate = False
out['text'] = 'Board minutes' in extract_text(path, password=password)
out['pdfminerSawLimit'] = any('not allow text extraction' in w for w in warnings)
print(json.dumps(out))
