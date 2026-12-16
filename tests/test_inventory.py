import concurrent.futures
import pathlib
import sqlite3
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]


class InventoryTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = pathlib.Path(self.tmp.name) / 'market.sqlite'
        with self.connect() as db:
            for migration in sorted((ROOT / 'migrations').glob('*.sql')):
                db.executescript(migration.read_text())
            db.execute("INSERT INTO users(id,email,name,role,email_verified_at) VALUES('u','host@example.test','Host','host',CURRENT_TIMESTAMP)")
            db.execute("INSERT INTO hosts(id,user_id,display_name,status) VALUES('h','u','Host','approved')")
            db.execute("INSERT INTO experiences(id,host_id,category_id,title,description,location,duration_minutes,price_minor,status) VALUES('e','h','gather','Dinner','A lovely shared dinner','Toronto',120,6500,'published')")
            db.execute("INSERT INTO occurrences(id,experience_id,starts_at,ends_at,timezone,capacity) VALUES('o','e','2030-01-01T18:00:00Z','2030-01-01T20:00:00Z','America/Toronto',1)")

    def tearDown(self):
        self.tmp.cleanup()

    def connect(self):
        db = sqlite3.connect(self.path, timeout=10)
        db.execute('PRAGMA foreign_keys=ON')
        db.execute('PRAGMA busy_timeout=10000')
        return db

    def reserve(self, n):
        with self.connect() as db:
            db.execute('BEGIN IMMEDIATE')
            db.execute("INSERT INTO bookings(id,reference,occurrence_id,host_id,purchaser_name,purchaser_email,quantity,price_minor,amount_minor,fee_bps,fee_minor,currency,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,'cad','pending_payment')", (f'b{n}',f'REF{n}','o','h','Buyer','buyer@example.test',1,6500,6500,1500,975))
            db.execute('INSERT INTO reservations(booking_id,occurrence_id,quantity) VALUES(?,?,1)', (f'b{n}','o'))

    def test_concurrent_final_spot_cannot_oversell(self):
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            futures=[pool.submit(self.reserve,n) for n in (1,2)]
            results=[]
            for future in futures:
                try:
                    future.result()
                    results.append('ok')
                except sqlite3.IntegrityError as error:
                    results.append(str(error))
        self.assertEqual(results.count('ok'),1)
        self.assertTrue(any('sold_out' in value for value in results))
        with self.connect() as db:
            self.assertEqual(db.execute("SELECT reserved+sold FROM occurrences WHERE id='o'").fetchone()[0],1)
            self.assertEqual(db.execute('SELECT COUNT(*) FROM bookings').fetchone()[0],1)

    def test_consumption_and_ticket_uniqueness(self):
        self.reserve(1)
        with self.connect() as db:
            db.execute("UPDATE reservations SET consumed_at=CURRENT_TIMESTAMP WHERE booking_id='b1'")
            self.assertEqual(db.execute("SELECT reserved,sold FROM occurrences WHERE id='o'").fetchone(),(0,1))
            db.execute("INSERT INTO tickets(id,booking_id,occurrence_id,ordinal,token_hash,reference) VALUES('t1','b1','o',1,'hash1','TICKET1')")
            with self.assertRaises(sqlite3.IntegrityError):
                db.execute("INSERT INTO tickets(id,booking_id,occurrence_id,ordinal,token_hash,reference) VALUES('t2','b1','o',1,'hash2','TICKET2')")

    def test_expired_reservation_releases_one_spot(self):
        self.reserve(1)
        with self.connect() as db:
            db.execute("UPDATE reservations SET released_at=CURRENT_TIMESTAMP WHERE booking_id='b1'")
            self.assertEqual(db.execute("SELECT reserved,sold FROM occurrences WHERE id='o'").fetchone(),(0,0))
        self.reserve(2)


if __name__ == '__main__':
    unittest.main()
