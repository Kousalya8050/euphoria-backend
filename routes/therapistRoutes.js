const express = require('express');
const multer = require('multer');
const router = express.Router();
const therapistController = require('../controllers/therapistController');
const ukTherapistController = require('../controllers/ukTherapistController');
const registryController = require('../controllers/therapistRegistryController');

// Files from the partner form are held in memory, then uploaded to Spaces.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 2, fields: 40 },
}).fields([
  { name: 'photo', maxCount: 1 },
  { name: 'licenceDoc', maxCount: 1 },
]);

function handleUpload(req, res, next) {
  upload(req, res, (err) => {
    if (!err) return next();
    const tooBig = err.code === 'LIMIT_FILE_SIZE';
    const field = err.field === 'licenceDoc' ? 'licenceDoc' : 'photo';
    res.status(400).json({
      success: false,
      message: tooBig ? 'That file is too big (5 MB maximum).' : 'We could not read the uploaded file.',
      errors: { [field]: tooBig ? 'Please choose a file under 5 MB.' : 'Please choose a different file.' },
    });
  });
}

// GET /api/therapists?zip=12345            (USA, NPI Registry)
router.get('/', therapistController.searchByZip);

// GET /api/therapists/uk?postcode=SW1A1AA  (England, NHS Service Search API)
router.get('/uk', ukTherapistController.searchByPostcode);

// GET /api/therapists/search?country=IN&q=560001  (therapists registered with us)
router.get('/search', registryController.search);

// POST /api/therapists/register  (the "Partner with us" form)
router.post('/register', handleUpload, registryController.register);

module.exports = router;
