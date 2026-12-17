"""Checks the EU's real trusted lists without Folio: lxml canonicalizes and cryptography verifies each XML signature,
the list of lists is held to the signing certificates the Official Journal publishes (OJ C, C/2026/1944, 15.4.2026), and
each country's list to the certificates the list of lists names for that country. What each list vouches for is
counted as Folio counts it, so the two can be set side by side.

Usage: python -I tools/eu_lists_check.py <pydeps> <eu-lotl.xml> <folder holding the countries' lists, any depth> [--fetch <out folder>]

With --fetch, each country's list is first fetched from where the list of lists says, each into a folder of its own.
"""
import base64, hashlib, json, os, subprocess, sys

pydeps, lotl_path, folder = sys.argv[1:4]
fetch_to = sys.argv[sys.argv.index('--fetch') + 1] if '--fetch' in sys.argv else None
sys.path.insert(0, pydeps)
from lxml import etree
from cryptography import x509
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec, padding, rsa
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

DS = 'http://www.w3.org/2000/09/xmldsig#'
TSL = 'http://uri.etsi.org/02231/v2#'
NS = {'ds': DS, 'tsl': TSL}
# The Official Journal's digests of the certificates that may sign the list of lists.
OJ_SIGNERS = {
    'c0641c4f7d56c431b1c924742db7fce9c1eef7d7fd212113a2768486b3abcdc5',
    'e0a620fbb6747362bb933ac44169d676a553444716cf5f31605f12a22b8396b1',
    'df7e29360c34b2b8d6d5f40325c1d4d12c9922cecd33b7407674a74b2b3ca1e5',
    'b63d416744e7098bf9ec2caa596a93bc2468e37f8284ba65ecc061711bcbaa18',
    '236103f03a8031ae8f47f9059bf8de38564cdbfebedde4a597d50f8980aa653b',
    'd2064fdd70f6982dcc516b86d9d5c56aea939417c624b2e478c0b29de54f8474',
}
HASHES = {
    'http://www.w3.org/2000/09/xmldsig#sha1': hashes.SHA1, 'http://www.w3.org/2001/04/xmlenc#sha256': hashes.SHA256,
    'http://www.w3.org/2001/04/xmldsig-more#sha384': hashes.SHA384, 'http://www.w3.org/2001/04/xmlenc#sha512': hashes.SHA512,
}
SIGS = {
    'http://www.w3.org/2000/09/xmldsig#rsa-sha1': ('rsa', hashes.SHA1), 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256': ('rsa', hashes.SHA256),
    'http://www.w3.org/2001/04/xmldsig-more#rsa-sha384': ('rsa', hashes.SHA384), 'http://www.w3.org/2001/04/xmldsig-more#rsa-sha512': ('rsa', hashes.SHA512),
    'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha256': ('ec', hashes.SHA256), 'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha384': ('ec', hashes.SHA384),
    'http://www.w3.org/2001/04/xmldsig-more#ecdsa-sha512': ('ec', hashes.SHA512),
    'http://www.w3.org/2007/05/xmldsig-more#sha256-rsa-MGF1': ('pss', hashes.SHA256), 'http://www.w3.org/2007/05/xmldsig-more#sha384-rsa-MGF1': ('pss', hashes.SHA384),
    'http://www.w3.org/2007/05/xmldsig-more#sha512-rsa-MGF1': ('pss', hashes.SHA512),
}
ANCHOR_TYPES = {'CA/QC', 'NationalRootCA-QC', 'TSA/QTST'}
ANCHOR_STATUSES = {'granted', 'recognisedatnationallevel', 'undersupervision', 'accredited', 'supervisionincessation'}


def after(uri, marker):
    uri = (uri or '').strip()
    return uri.split(marker, 1)[1] if marker in uri else uri.rsplit('/', 1)[-1]


EXC = 'http://www.w3.org/2001/10/xml-exc-c14n#'
ENVELOPED = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature'
parser = etree.XMLParser(resolve_entities=False, no_network=True, remove_blank_text=False, huge_tree=True)


def c14n(el, algorithm, prefixes=None):
    exclusive = algorithm.startswith(EXC)
    return etree.tostring(el, method='c14n', exclusive=exclusive, with_comments=algorithm.endswith('WithComments'), inclusive_ns_prefixes=prefixes if exclusive else None)


def verify(path):
    tree = etree.parse(path, parser)
    root = tree.getroot()
    sig = root.find('ds:Signature', NS)
    if sig is None:
        return {'signed': False}
    info = sig.find('ds:SignedInfo', NS)
    problems = []
    for ref in info.findall('ds:Reference', NS):
        uri = ref.get('URI', '')
        if uri == '':
            target = root
        else:
            hits = root.xpath('//*[@Id=$i or @ID=$i or @id=$i]', i=uri[1:])
            target = hits[0] if hits else None
        if target is None:
            problems.append(f'reference {uri} not found')
            continue
        transforms = [t.get('Algorithm') for t in ref.findall('ds:Transforms/ds:Transform', NS)]
        node = target
        if ENVELOPED in transforms:
            copy = etree.fromstring(etree.tostring(root), parser)
            for s in copy.findall('ds:Signature', NS):
                # lxml drops an element's tail with it; the enveloped transform removes the element only.
                parent, tail = s.getparent(), s.tail
                prev = s.getprevious()
                parent.remove(s)
                if tail:
                    if prev is not None:
                        prev.tail = (prev.tail or '') + tail
                    else:
                        parent.text = (parent.text or '') + tail
            node = copy if uri == '' else copy.xpath('//*[@Id=$i or @ID=$i or @id=$i]', i=uri[1:])[0]
        algo = next((t for t in transforms if t != ENVELOPED), 'http://www.w3.org/TR/2001/REC-xml-c14n-20010315')
        data = c14n(node, algo)
        h = HASHES[ref.find('ds:DigestMethod', NS).get('Algorithm')]()
        d = hashes.Hash(h)
        d.update(data)
        if base64.b64encode(d.finalize()).decode() != ''.join(ref.find('ds:DigestValue', NS).text.split()):
            problems.append(f'digest of {uri or "the document"} does not match')
    cert_b64 = ''.join(sig.find('.//ds:X509Certificate', NS).text.split())
    der = base64.b64decode(cert_b64)
    cert = x509.load_der_x509_certificate(der)
    method = info.find('ds:SignatureMethod', NS).get('Algorithm')
    kind, h = SIGS[method]
    canon = info.find('ds:CanonicalizationMethod', NS).get('Algorithm')
    signed = c14n(info, canon)
    value = base64.b64decode(''.join(sig.find('ds:SignatureValue', NS).text.split()))
    key = cert.public_key()
    try:
        if kind == 'rsa':
            key.verify(value, signed, padding.PKCS1v15(), h())
        elif kind == 'pss':
            key.verify(value, signed, padding.PSS(mgf=padding.MGF1(h()), salt_length=h.digest_size), h())
        else:
            half = len(value) // 2
            key.verify(encode_dss_signature(int.from_bytes(value[:half], 'big'), int.from_bytes(value[half:], 'big')), signed, ec.ECDSA(h()))
    except InvalidSignature:
        problems.append('signature value does not verify')
    return {'signed': True, 'intact': not problems, 'problems': problems, 'signer': cert.subject.rfc4514_string(), 'sha256': hashlib.sha256(der).hexdigest(), 'method': method.split('#')[-1]}


lotl = etree.parse(lotl_path, parser).getroot()
pointers = {}
for p in lotl.findall('.//tsl:PointersToOtherTSL/tsl:OtherTSLPointer', NS):
    loc = p.findtext('tsl:TSLLocation', namespaces=NS)
    terr = p.findtext('.//tsl:SchemeTerritory', namespaces=NS)
    mime = next((t.text for t in p.iter() if t.tag.endswith('MimeType')), '')
    # Trusted lists give these in their own namespace, inside DigitalId.
    certs = {hashlib.sha256(base64.b64decode(''.join(c.text.split()))).hexdigest() for c in p.iter() if isinstance(c.tag, str) and c.tag.endswith('}X509Certificate') and c.text}
    if mime and 'xml' in mime:
        pointers.setdefault(terr, []).append({'location': loc, 'certs': certs})

if fetch_to:
    for terr, ps in pointers.items():
        if terr == 'EU':
            continue
        for i, p in enumerate(ps):
            out = os.path.join(fetch_to, f'{terr}-{i}')
            os.makedirs(out, exist_ok=True)
            subprocess.run(['curl', '-sL', '--max-time', '120', '-o', os.path.join(out, 'list.xml'), p['location']], capture_output=True)

report = {'lotl': verify(lotl_path)}
report['lotl']['signerInOfficialJournal'] = report['lotl'].get('sha256') in OJ_SIGNERS
countries = {}
for base, _, files in os.walk(folder):
    for f in files:
        if not f.endswith('.xml'):
            continue
        path = os.path.join(base, f)
        try:
            root = etree.parse(path, parser).getroot()
        except Exception as e:
            countries[path] = {'error': str(e)[:100]}
            continue
        terr = root.findtext('tsl:SchemeInformation/tsl:SchemeTerritory', namespaces=NS)
        if not terr or terr == 'EU':
            continue
        r = verify(path)
        named = set().union(*[p['certs'] for p in pointers.get(terr, [])]) if pointers.get(terr) else set()
        r['signerNamedByLotl'] = r.get('sha256') in named
        services = root.findall('.//tsl:TSPService', NS)
        r['services'] = len(services)
        # What the list vouches for now: the certificates of qualified CAs, national roots and qualified timestamp
        # services whose current status is in force, each once.
        anchors = set()
        for svc in services:
            info = svc.find('tsl:ServiceInformation', NS)
            if info is None:
                continue
            kind = after(info.findtext('tsl:ServiceTypeIdentifier', default='', namespaces=NS), '/Svctype/')
            status = after(info.findtext('tsl:ServiceStatus', default='', namespaces=NS), '/Svcstatus/')
            identity = info.find('tsl:ServiceDigitalIdentity', NS)
            if kind not in ANCHOR_TYPES or status not in ANCHOR_STATUSES or identity is None:
                continue
            for c in identity.iter():
                if isinstance(c.tag, str) and c.tag.endswith('}X509Certificate') and c.text:
                    anchors.add(hashlib.sha256(base64.b64decode(''.join(c.text.split()))).hexdigest())
        r['anchors'] = len(anchors)
        r['size'] = os.path.getsize(path)
        countries[terr] = r
report['countries'] = countries
report['summary'] = {
    'countries': len(countries),
    'intactAndNamed': sum(1 for c in countries.values() if c.get('intact') and c.get('signerNamedByLotl')),
    'failed': {k: v.get('problems') or v.get('error') or ('signer not named' if not v.get('signerNamedByLotl') else '') for k, v in countries.items() if not (v.get('intact') and v.get('signerNamedByLotl'))},
    'bytes': sum(c.get('size', 0) for c in countries.values()),
}
print(json.dumps(report, indent=1))
