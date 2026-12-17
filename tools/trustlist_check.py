"""Checks Folio's reading of XML signatures against independent libraries, in both directions.
lxml canonicalizes and cryptography signs a list here, in the layout real trusted lists use, and Folio has to accept it, and
to refuse it once changed. Then Folio signs one, and lxml and cryptography have to accept that.
Usage: python tools/trustlist_check.py <pydeps> <work folder>
"""
import base64, datetime, hashlib, json, os, subprocess, sys

pydeps, work = sys.argv[1:3]
sys.path.insert(0, pydeps)
from lxml import etree
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, padding, rsa
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature, encode_dss_signature
from cryptography.x509.oid import NameOID

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.makedirs(work, exist_ok=True)
DS = 'http://www.w3.org/2000/09/xmldsig#'
XADES = 'http://uri.etsi.org/01903/v1.3.2#'
C14N = 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315'
EXC = 'http://www.w3.org/2001/10/xml-exc-c14n#'


def certificate(key, name):
    subject = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, name)])
    now = datetime.datetime(2026, 1, 1)
    return (x509.CertificateBuilder().subject_name(subject).issuer_name(subject).public_key(key.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(now).not_valid_after(now + datetime.timedelta(days=3650)).sign(key, hashes.SHA256()))


def canonical(element, exclusive):
    return etree.tostring(element, method='c14n', exclusive=exclusive, with_comments=False)


def digest(data):
    return base64.b64encode(hashlib.sha256(data).digest()).decode()


# Comments, odd spacing and attribute order, a namespace declared high up and used lower down, entities, and xml:lang.
BODY = '''<?xml version="1.0" encoding="UTF-8"?>
<!-- A comment before it all -->
<tsl:TrustServiceStatusList xmlns:tsl="http://uri.etsi.org/02231/v2#" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:unused="urn:not-used" TSLTag="http://uri.etsi.org/19612/TSLTag" Id="tsl-1">
  <tsl:SchemeInformation>
    <tsl:TSLVersionIdentifier>5</tsl:TSLVersionIdentifier>
    <tsl:TSLSequenceNumber>7</tsl:TSLSequenceNumber>
    <tsl:TSLType>http://uri.etsi.org/TrstSvc/TrustedList/TSLType/EUgeneric</tsl:TSLType>
    <tsl:SchemeOperatorName><tsl:Name xml:lang="de">B&#252;ro &amp; Partner</tsl:Name><tsl:Name   xml:lang="en"  >Office &amp; partners &lt;EU&gt;</tsl:Name></tsl:SchemeOperatorName>
    <tsl:SchemeTerritory>DE</tsl:SchemeTerritory>
    <tsl:ListIssueDateTime>2026-01-01T00:00:00Z</tsl:ListIssueDateTime>
    <tsl:NextUpdate><tsl:dateTime>2099-01-01T00:00:00Z</tsl:dateTime></tsl:NextUpdate>
  </tsl:SchemeInformation>
  <tsl:TrustServiceProviderList/>
<!-- SIGNATURE -->
</tsl:TrustServiceStatusList>
'''


def signed_list(key, cert, inclusive_info):
    """Builds what real lists have: a reference to the whole, and one to signed properties held inside the signature."""
    der = cert.public_bytes(serialization.Encoding.DER)
    template = BODY.replace('<!-- SIGNATURE -->', '''<ds:Signature xmlns:ds="%s" Id="sig"><ds:SignedInfo><ds:CanonicalizationMethod Algorithm="%s"/><ds:SignatureMethod Algorithm="%s"/>
<ds:Reference URI=""><ds:Transforms><ds:Transform Algorithm="http://www.w3.org/2000/09/xmldsig#enveloped-signature"/><ds:Transform Algorithm="%s"/></ds:Transforms><ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/><ds:DigestValue>WHOLE</ds:DigestValue></ds:Reference>
<ds:Reference URI="#props" Type="http://uri.etsi.org/01903#SignedProperties"><ds:Transforms><ds:Transform Algorithm="%s"/></ds:Transforms><ds:DigestMethod Algorithm="http://www.w3.org/2001/04/xmlenc#sha256"/><ds:DigestValue>PROPS</ds:DigestValue></ds:Reference>
</ds:SignedInfo><ds:SignatureValue>VALUE</ds:SignatureValue><ds:KeyInfo><ds:X509Data><ds:X509Certificate>%s</ds:X509Certificate></ds:X509Data></ds:KeyInfo><ds:Object><xades:QualifyingProperties xmlns:xades="%s" Target="#sig"><xades:SignedProperties Id="props"><xades:SignedSignatureProperties><xades:SigningTime>2026-01-01T00:00:00Z</xades:SigningTime></xades:SignedSignatureProperties></xades:SignedProperties></xades:QualifyingProperties></ds:Object></ds:Signature>''' % (
        DS, C14N if inclusive_info else EXC, 'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256' if isinstance(key, ec.EllipticCurvePrivateKey) else 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256', EXC if not inclusive_info else C14N, C14N if inclusive_info else EXC, base64.b64encode(der).decode(), XADES))
    doc = etree.fromstring(template.encode('utf8'))
    signature = doc.find('{%s}Signature' % DS)
    exclusive = not inclusive_info
    # The whole, with the signature taken out.
    whole = etree.fromstring(template.encode('utf8'))
    gone = whole.find('{%s}Signature' % DS)
    # Only the element goes. lxml keeps the text after an element with it, and that has to stay.
    before = gone.getprevious()
    before.tail = (before.tail or '') + (gone.tail or '')
    gone.getparent().remove(gone)
    whole_digest = digest(canonical(whole, exclusive))
    props = doc.find('.//{%s}SignedProperties' % XADES)
    props_digest = digest(canonical(props, exclusive))
    text = template.replace('WHOLE', whole_digest).replace('PROPS', props_digest)
    doc = etree.fromstring(text.encode('utf8'))
    info = doc.find('{%s}Signature/{%s}SignedInfo' % (DS, DS))
    data = canonical(info, exclusive)
    if isinstance(key, ec.EllipticCurvePrivateKey):
        r, s = decode_dss_signature(key.sign(data, ec.ECDSA(hashes.SHA256())))
        value = r.to_bytes(32, 'big') + s.to_bytes(32, 'big')
    else:
        value = key.sign(data, padding.PKCS1v15(), hashes.SHA256())
    return text.replace('VALUE', base64.b64encode(value).decode()), der


def folio_check(path, expected):
    r = subprocess.run(['node', os.path.join(root, 'tools', 'run-ts.mjs'), os.path.join(root, 'tools', 'trustlist-check.ts'), 'check', path, expected], capture_output=True, text=True, encoding='utf8', cwd=root)
    if r.returncode != 0:
        raise SystemExit(r.stderr[-800:])
    return json.loads(r.stdout.strip().splitlines()[-1])


results = []
ec_key = ec.generate_private_key(ec.SECP256R1())
rsa_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
for label, key, inclusive in [('ECDSA, exclusive', ec_key, False), ('ECDSA, inclusive', ec_key, True), ('RSA, exclusive', rsa_key, False), ('RSA, inclusive', rsa_key, True)]:
    text, der = signed_list(key, certificate(key, label), inclusive)
    path = os.path.join(work, label.replace(', ', '-').lower() + '.xml')
    with open(path, 'w', encoding='utf8', newline='') as f:
        f.write(text)
    cert_path = path + '.der'
    with open(cert_path, 'wb') as f:
        f.write(der)
    good = folio_check(path, cert_path)
    # The same list with one word changed, inside what the first reference covers.
    changed = path + '.changed'
    with open(changed, 'w', encoding='utf8', newline='') as f:
        f.write(text.replace('<tsl:TSLSequenceNumber>7<', '<tsl:TSLSequenceNumber>8<'))
    bad = folio_check(changed, cert_path)
    # And with the signed properties changed, which only the second covers.
    other = path + '.props'
    with open(other, 'w', encoding='utf8', newline='') as f:
        f.write(text.replace('2026-01-01T00:00:00Z</xades:SigningTime>', '2025-01-01T00:00:00Z</xades:SigningTime>'))
    bad2 = folio_check(other, cert_path)
    results.append({'list': label, 'accepted': good['intact'] and good['signerExpected'], 'refused when changed': not bad['intact'], 'refused when properties changed': not bad2['intact'], 'problems': good['problems']})
    print(json.dumps(results[-1]), flush=True)

# Now the other way: Folio signs, and these libraries check.
made = os.path.join(work, 'folio-signed.xml')
r = subprocess.run(['node', os.path.join(root, 'tools', 'run-ts.mjs'), os.path.join(root, 'tools', 'trustlist-check.ts'), 'sign', made], capture_output=True, text=True, encoding='utf8', cwd=root)
if r.returncode != 0:
    raise SystemExit(r.stderr[-800:])
doc = etree.parse(made).getroot()
signature = doc.find('{%s}Signature' % DS)
info = signature.find('{%s}SignedInfo' % DS)
cert = x509.load_der_x509_certificate(base64.b64decode(signature.find('.//{%s}X509Certificate' % DS).text))
value = base64.b64decode(signature.find('{%s}SignatureValue' % DS).text)
data = canonical(info, True)
half = len(value) // 2
cert.public_key().verify(encode_dss_signature(int.from_bytes(value[:half], 'big'), int.from_bytes(value[half:], 'big')), data, ec.ECDSA(hashes.SHA256()))
whole = etree.parse(made).getroot()
gone = whole.find('{%s}Signature' % DS)
gone.getparent().remove(gone)
want = signature.find('.//{%s}DigestValue' % DS).text
got = digest(canonical(whole, True))
ok = want == got
print(json.dumps({'Folio signed, checked by lxml and cryptography': ok}))
failed = [x for x in results if not (x['accepted'] and x['refused when changed'] and x['refused when properties changed'])]
print(f'Lists: {len(results)} failed: {len(failed)}')
sys.exit(1 if failed or not ok else 0)
