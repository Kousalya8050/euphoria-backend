const express = require('express');
const router = express.Router();
const therapistController = require('../controllers/therapistController');

// GET /api/therapists?zip=12345
router.get('/', therapistController.searchByZip);

module.exports = router;
