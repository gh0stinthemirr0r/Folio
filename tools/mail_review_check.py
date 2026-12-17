"""Review by email, checked from outside: Python's mail parser takes the messages apart, and pikepdf reads the document and the comments.

Usage: python mail_review_check.py <pdf> <cli> <pydeps> <work>
"""
import email
import email.policy
import json
import os
import subprocess
import sys

pdf, cli, pydeps, work = sys.argv[1:5]
sys.path.insert(0, pydeps)
import pikepdf  # noqa: E402

os.makedirs(work, exist_ok=True)
failures = []


def check(name, ok, detail=''):
    print(('ok  ' if ok else 'FAIL'), name, detail)
    if not ok:
        failures.append(name)


def folio(*args):
    r = subprocess.run(['node', cli, *args], capture_output=True, text=True, timeout=300)
    if r.returncode:
        raise SystemExit(f'folio {" ".join(args)}: {r.stderr[:600]}')
    return json.loads(r.stdout)


def mail_of(path):
    with open(path, 'rb') as f:
        return email.message_from_binary_file(f, policy=email.policy.default)


def attachments(msg):
    return [(p.get_filename(), p.get_content_type(), p.get_content()) for p in msg.iter_attachments()]


# Out to two reviewers, with a name beyond plain ASCII in the sender.
sent_pdf = os.path.join(work, 'sent.pdf')
out = folio('review', 'email-send', pdf, '-o', sent_pdf, '--to', '["pat@example.com","sam@example.com"]', '--from', 'Zoë Example <zoe@example.com>', '--subject', 'Résumé to read', '--message', 'Thoughts welcome', '--deadline', 'Friday', '--json')
eml = next(f for f in out['written'] if f.endswith('.eml'))
msg = mail_of(eml)
check('addressed to both reviewers', [a.addr_spec for a in msg['To'].addresses] == ['pat@example.com', 'sam@example.com'], msg['To'])
check('sender reads back with its accent', msg['From'].addresses[0].display_name == 'Zoë Example', msg['From'])
check('subject reads back with its accents', msg['Subject'] == 'Résumé to read', msg['Subject'])
check('opens as a message to send', msg['X-Unsent'] == '1')
check('no defects found by the parser', not msg.defects and not any(p.defects for p in msg.walk()), str(msg.defects))
body = msg.get_body(preferencelist=('plain',)).get_content()
check('the message says what was asked', 'Thoughts welcome' in body and 'Friday' in body)
att = attachments(msg)
check('the document is attached', len(att) == 1 and att[0][1] == 'application/pdf')
reviewer_pdf = os.path.join(work, 'reviewer.pdf')
with open(reviewer_pdf, 'wb') as f:
    f.write(att[0][2])
with pikepdf.open(reviewer_pdf, allow_overwriting_input=True) as p:
    check('the attached document opens elsewhere', len(p.pages) > 0, f'{len(p.pages)} pages')
    check('it says who gets the comments', str(p.Root.FolioReview.Initiator) == 'Zoë Example <zoe@example.com>')
    # The reviewer's comment comes from outside Folio: an annotation pikepdf adds, so nothing here depends on Folio's way of writing one.
    p.pages[0].Annots = p.make_indirect(pikepdf.Array(list(p.pages[0].get('/Annots', pikepdf.Array())) + [p.make_indirect(pikepdf.Dictionary(Type=pikepdf.Name.Annot, Subtype=pikepdf.Name.Text, Rect=[20, 20, 40, 40], Contents='Outside comment', T='Pat', NM='outside-1', M="D:20261105120000Z"))]))
    p.save(reviewer_pdf)

# Back again, to whoever the document says.
out = folio('review', 'email-return', reviewer_pdf, '--from', 'pat@example.com', '--message', 'See my note', '--json')
back = out['written'][0]
msg = mail_of(back)
check('comes back to the sender', msg['To'].addresses[0].addr_spec == 'zoe@example.com', msg['To'])
check('from the reviewer', msg['From'].addresses[0].addr_spec == 'pat@example.com')
att = attachments(msg)
check('with a comments file', len(att) == 1 and att[0][0].endswith('.fdf'), str(att[0][:2]))
fdf_path = os.path.join(work, 'back.fdf')
with open(fdf_path, 'wb') as f:
    f.write(att[0][2])
check('the file is FDF', att[0][2].startswith(b'%FDF'))
check('and much smaller than the document', len(att[0][2]) < os.path.getsize(reviewer_pdf) or os.path.getsize(reviewer_pdf) < 4096, f'{len(att[0][2])} of {os.path.getsize(reviewer_pdf)} bytes')
# An FDF has no page tree for qpdf to open, but its one object is PDF syntax, which qpdf's own parser can read.
start = att[0][2].index(b'1 0 obj') + len(b'1 0 obj')
root = pikepdf.Object.parse(att[0][2][start:att[0][2].index(b'endobj', start)].strip())
names = [(str(a.Contents), str(a.T), str(a.NM), int(a.Page)) for a in root.FDF.Annots if '/Contents' in a]
check('the comment is in the file', ('Outside comment', 'Pat', 'outside-1', 0) in names, str(names[:3]))

# Merged on the sender's desk, twice: from the message, then from the file alone.
first = os.path.join(work, 'merged.pdf')
out = folio('review', 'email-merge', sent_pdf, '--file', back, '-o', first, '--json')
check('brought in', out['report']['added'] >= 1, str(out['report']))
second = os.path.join(work, 'merged2.pdf')
out = folio('review', 'email-merge', first, '--file', fdf_path, '-o', second, '--json')
check('not brought in twice', out['report']['added'] == 0, str(out['report']))


def comments_in(path):
    with pikepdf.open(path) as p:
        found = []
        for page in p.pages:
            for a in page.get('/Annots', []):
                if a.get('/Subtype') == pikepdf.Name.Text:
                    found.append((str(a.get('/Contents', '')), str(a.get('/T', ''))))
        return found


check('the comment reached the sender\'s copy', ('Outside comment', 'Pat') in comments_in(first), str(comments_in(first)))
check('once', comments_in(second).count(('Outside comment', 'Pat')) == 1)

# A message from a mail program, in the shapes they use: nested parts, a quoted name, line endings of one kind.
from email.message import EmailMessage  # noqa: E402

other = EmailMessage()
other['From'] = 'Sam <sam@example.com>'
other['To'] = 'Zoë <zoe@example.com>'
other['Subject'] = 'Mes commentaires'
other.set_content('Voilà')
other.add_alternative('<p>Voilà</p>', subtype='html')
other.add_attachment(att[0][2], maintype='application', subtype='vnd.fdf', filename='commentaires é.fdf')
other_path = os.path.join(work, 'from-elsewhere.eml')
with open(other_path, 'wb') as f:
    f.write(other.as_bytes())
out = folio('review', 'email-merge', sent_pdf, '--file', other_path, '-o', os.path.join(work, 'merged3.pdf'), '--json')
check('a message made by another program merges', out['report']['added'] >= 1, str(out['report']))

print('\nfailures:', len(failures), failures)
sys.exit(1 if failures else 0)
